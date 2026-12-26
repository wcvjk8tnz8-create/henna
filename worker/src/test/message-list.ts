/**
 * 邮件列表 / 计数接口测试 —— 针对「有时候邮件看不到」。
 *
 * 复现与锁死这几件事：
 *  - 旧版默认 limit=50，第 51 封之后根本不返回（截图里「共 50 封」就是撞上了截断）
 *  - /message/meta 的 total 必须和列表口径一致
 *  - 被 AI 判垃圾而隐藏的数量要报出来
 *  - 近 7 天「收件地址无人认领」被丢弃的数量要报出来
 *  - 空壳 HTML 不能再把纯文本正文藏起来（lib/mailbody 覆盖）
 */
export {};

import { Hono } from 'hono';
import message from '../routes/message';
import { bindErrorHandler } from '../lib/http';
import { signJwt } from '../lib/jwt';
import { pickBody, hasVisibleHtml, sanitizeMailHtml } from '../../../web/src/lib/mailbody';
import type { Env } from '../env';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`, extra ? JSON.stringify(extra) : ''); }
}

interface Row {
  id: number;
  user_id: number;
  direction: string;
  is_spam: number;
  is_star: number;
  subject: string;
  from_addr: string;
  to_addr: string;
  created_at: number;
}

function makeDb(opts: { spamHide: string; rows: Row[]; dropped?: number }) {
  const calls: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return this; },
        async first<T>(): Promise<T | null> {
          calls.push({ sql, args: [...args] });
          if (sql.includes('FROM user WHERE id')) {
            return { id: 1, email: 'admin@r0.us.ci', role: 'admin', quota: 50, used: 0 } as T;
          }
          if (sql.includes('SELECT value FROM setting')) {
            if (sql.includes('spam_hide_inbox')) return null; // 走默认设置
            return null;
          }
          if (sql.includes('SELECT COUNT(*) AS n FROM inbound_log')) {
            return { n: opts.dropped ?? 0 } as T;
          }
          if (sql.includes('SELECT COUNT(*) AS n')) {
            // 依据 WHERE 里 is_spam 的条件给出计数
            const isSpamOne = /\bis_spam\s*=\s*1/.test(sql);
            const isSpamZero = /\bis_spam\s*=\s*0/.test(sql);
            const userFilter = sql.includes('user_id = ?');
            const rows = opts.rows.filter((r) => {
              if (userFilter && r.user_id !== 1) return false;
              if (isSpamOne && r.is_spam !== 1) return false;
              if (isSpamZero && r.is_spam !== 0) return false;
              return true;
            });
            return { n: rows.length } as T;
          }
          return null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          calls.push({ sql, args: [...args] });
          if (sql.includes('FROM setting')) {
            return { results: [{ key: 'spam_hide_inbox', value: opts.spamHide }] as T[] };
          }
          if (sql.includes('SELECT COUNT(*) AS n')) {
            const n = await stmt.first<{ n: number }>();
            return { results: [n] as T[] };
          }
          if (sql.includes('FROM mail_message')) {
            const isSpamOne = /\bis_spam\s*=\s*1/.test(sql);
            const isSpamZero = /\bis_spam\s*=\s*0/.test(sql);
            const userFilter = !sql.includes('LEFT JOIN user');
            let rows = opts.rows.filter((r) => {
              if (userFilter && r.user_id !== 1) return false;
              if (isSpamOne && r.is_spam !== 1) return false;
              if (isSpamZero && r.is_spam !== 0) return false;
              return r.direction === 'in';
            });
            rows = rows.sort((a, b) => b.created_at - a.created_at);
            // 最后两个参数是 LIMIT / OFFSET
            const limit = Number(args[args.length - 2] ?? 200);
            const offset = Number(args[args.length - 1] ?? 0);
            return { results: rows.slice(offset, offset + limit) as T[] };
          }
          return { results: [] as T[] };
        },
        async run() { return { meta: { changes: 1 } }; },
      };
      return stmt;
    },
  };
  return { db, calls };
}

const SECRET = 'web3hennamail';
async function build(opts: Parameters<typeof makeDb>[0]) {
  const { db, calls } = makeDb(opts);
  const env = { DB: db, JWT_SECRET: SECRET } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  bindErrorHandler(app);
  app.route('/api/message', message);
  const token = await signJwt({ sub: 1, email: 'admin@r0.us.ci', role: 'admin' }, SECRET);
  const get = async (p: string) => {
    const r = await app.request(
      new Request(`https://mail.test/api/message${p}`, { headers: { Authorization: `Bearer ${token}` } }),
      {},
      env,
    );
    const txt = await r.text();
    const j = JSON.parse(txt) as { ok: boolean; data?: unknown; error?: string };
    return { r, d: j.data as any };
  };
  return { get, calls };
}

function rows(n: number, spamFrom = 0): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    user_id: 1,
    direction: 'in',
    is_spam: i >= spamFrom ? 1 : 0,
    is_star: 0,
    subject: `Mail ${i + 1}`,
    from_addr: 'a@b.com',
    to_addr: 'admin@r0.us.ci',
    created_at: 1000000 - i,
  }));
}

console.log('邮件列表 / 计数：');
{
  const { get, calls } = await build({ spamHide: 'true', rows: rows(120, 100) });
  const list = await get('?box=in');
  check('默认不再截断到 50 封', list.d?.length === 100, { got: list.d?.length });
  const limitArg = calls.filter((c) => c.sql.includes('LIMIT')).map((c) => c.args.slice(-2));
  check('默认 limit=200、offset=0', limitArg[0]?.[0] === 200 && limitArg[0]?.[1] === 0, limitArg[0]);
  const meta = await get('/meta?box=in');
  check('meta.total 与列表口径一致（100 封正常信）', meta.d?.total === 100, meta.d);
  check('meta.hiddenSpam 报出被隐藏的 20 封', meta.d?.hiddenSpam === 20, meta.d);
  const more = await get('?box=in&limit=10&offset=10');
  check('offset 生效且返回的是下一页', more.d?.length === 10 && more.d?.[0]?.id === 11, more.d?.[0]);
}
{
  const { get } = await build({ spamHide: 'true', rows: rows(60, 50), dropped: 3 });
  const meta = await get('/meta?box=in');
  check('meta.dropped 报出未投递的 3 封', meta.d?.dropped === 3, meta.d);
}
{
  const { get } = await build({ spamHide: 'false', rows: rows(60, 50) });
  const meta = await get('/meta?box=in');
  check('关闭垃圾隐藏时 hiddenSpam=0、total=60', meta.d?.hiddenSpam === 0 && meta.d?.total === 60, meta.d);
}
{
  const { get } = await build({ spamHide: 'true', rows: rows(20, 15) });
  const spam = await get('/meta?box=spam');
  check('垃圾箱 total 只算垃圾', spam.d?.total === 5, spam.d);
}
{
  const { get } = await build({ spamHide: 'true', rows: rows(10, 8) });
  const all = await get('/meta?box=in&scope=all');
  check('scope=all 管理员可用且不误报', all.d?.scopeAll === true && all.d?.total === 8, all.d);
}

console.log('\n正文展示兜底：');
check('空壳 HTML 不算有正文', !hasVisibleHtml('<html><head></head><body></body></html>'));
check('只有 style 的空壳不算', !hasVisibleHtml('<style>.x{color:red}</style><div></div>'));
check('有文字的 HTML 算', hasVisibleHtml('<html><body><p>Hello world</p></body></html>'));
check('纯图片邮件也算', hasVisibleHtml('<html><body><img src="cid:a"></body></html>'));
check('空壳 HTML 时回退到 text_body', pickBody({ html_body: '<html><body></body></html>', text_body: '真正的内容' }).content === '真正的内容');
check('两者都空 → empty', pickBody({ html_body: '', text_body: '' }).kind === 'empty');
check('正常 HTML 优先', pickBody({ html_body: '<p>Rich</p>', text_body: 'plain' }).kind === 'html');
check('清洗掉 script', !sanitizeMailHtml('<p>ok</p><script>alert(1)</script>').includes('alert'));
check('清洗掉 on* 事件', !sanitizeMailHtml('<p onclick="x()">ok</p>').includes('onclick'));
check('清洗掉 javascript: 协议', !sanitizeMailHtml('<a href="javascript:alert(1)">x</a>').includes('javascript:'));
check('正常 HTML 内容保留', sanitizeMailHtml('<p>Hello</p>').includes('Hello'));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) throw new Error(`${fail} 项失败`);
