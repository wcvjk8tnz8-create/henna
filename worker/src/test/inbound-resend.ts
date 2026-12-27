/**
 * Resend email.received webhook 端到端测试。
 *
 * 起因：用户订阅了 email.received，邮件一封都看不到，且只有 resend 通道有问题。
 * 用官方文档的原始 payload 打完整 Hono 路由复现，根因是：
 *   data.to           = Resend 分配的入站地址（delivered@resend.dev）
 *   data.received_for = 邮件原本发给谁（转发场景）
 * 旧版只拿 to 做归属匹配 → 每封信都被判「收件地址无人认领」丢弃。
 *
 * 这里同时锁死：事件类型过滤、正文/附件回拉、headers 对象解析、
 * 无 Key / 回拉失败的降级与日志、幂等、密钥拒绝留痕。
 */
export {};

import { Hono } from 'hono';
import inbound from '../routes/inbound';
import { bindErrorHandler } from '../lib/http';
import type { Env } from '../env';
import { signJwt } from '../lib/jwt';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`, extra ? JSON.stringify(extra) : ''); }
}

interface Msg {
  id: number;
  message_id: string | null;
  external_id: string | null;
  to_addr: string;
  subject: string;
  text: string | null;
  html: string | null;
}
interface Log { source: string; status: string; reason: string; to_addr: string; event_id: string; created_at: number }

const REGISTERED = 'box@r0.us.ci';

function build(opts: { settings?: Record<string, string>; providerKey?: string; providerKeys?: string[] } = {}) {
  opts.settings = opts.settings ?? {};
  const state = { messages: [] as Msg[], logs: [] as Log[], atts: [] as { name: string }[] };
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return this; },
        async first<T>(): Promise<T | null> {
          if (sql.includes('direction = ?') && sql.includes('message_id = ?')) {
            const k = args[1];
            const hit = state.messages.find((m) => m.message_id === k || m.external_id === k);
            return (hit ? { id: hit.id } : null) as T | null;
          }
          if (sql.includes('FROM user WHERE id = ? AND status = ?')) {
            return { id: 1, email: 'admin@r0.us.ci', role: 'admin', quota: 50, used: 0 } as T;
          }
          if (sql.includes('FROM mail_address WHERE address')) {
            const a = String(args[0] ?? '').toLowerCase();
            return (a === REGISTERED ? { id: 1, user_id: 1 } : null) as T | null;
          }
          if (sql.includes('INSERT INTO mail_message') && sql.includes('RETURNING id')) {
            const id = state.messages.length + 1;
            state.messages.push({
              id,
              message_id: args[3] as string | null,
              external_id: args[4] as string | null,
              to_addr: String(args[7] ?? ''),
              subject: String(args[8] ?? ''),
              text: args[9] as string | null,
              html: args[10] as string | null,
            });
            return { id } as T;
          }
          if (sql.includes('SELECT text_body, html_body FROM mail_message WHERE id = ?')) {
            const m = state.messages.find((x) => x.id === Number(args[0]));
            return (m ? { text_body: m.text, html_body: m.html } : null) as T | null;
          }
          if (sql.includes("FROM inbound_log WHERE status = 'duplicate'")) {
            const since = Number(args[1] ?? 0);
            const ev = String(args[0] ?? '');
            const hit = state.logs.find(
              (l) => l.status === 'duplicate' && l.event_id === ev && l.created_at > since,
            );
            return (hit ? { id: 1 } : null) as T | null;
          }
          if (sql.includes('SELECT * FROM mail_message WHERE id = ?')) {
            const m = state.messages.find((x) => x.id === Number(args[0]));
            return (m ? {
              ...m,
              user_id: 1,
              direction: 'in',
              from_addr: 'sender@example.com',
              text_body: m.text,
              html_body: m.html,
            } : null) as T | null;
          }
          if (sql.includes('SELECT COUNT(*) AS n FROM inbound_log')) return { n: 0 } as T;
          return null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          if (sql.includes('FROM setting')) {
            return {
              results: Object.entries(opts.settings ?? {}).map(([key, value]) => ({ key, value })) as T[],
            };
          }
          if (sql.includes('FROM mail_provider')) {
            return {
              results: (opts.providerKeys ?? (opts.providerKey ? [opts.providerKey] : []))
                .map((k) => ({ config: JSON.stringify({ apiKey: k }) })) as T[],
            };
          }
          if (sql.includes('FROM mail_rule') || sql.includes('FROM inbound_log')) return { results: [] as T[] };
          return { results: [] as T[] };
        },
        async run() {
          if (sql.includes('INSERT INTO inbound_log')) {
            state.logs.push({
              source: String(args[0] ?? ''),
              status: String(args[7] ?? ''),
              reason: String(args[8] ?? ''),
              to_addr: String(args[3] ?? ''),
              event_id: String(args[1] ?? ''),
              created_at: Number(args[9] ?? Date.now()),
            });
          }
          if (sql.includes('UPDATE mail_message SET text_body')) {
            const m = state.messages.find((x) => x.id === Number(args[3]));
            if (m) { m.text = args[0] as string | null; m.html = args[1] as string | null; }
          }
          if (sql.includes('INSERT INTO mail_attachment')) {
            state.atts.push({ name: String(args[1] ?? '') });
          }
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
  const env = {
    DB: db,
    JWT_SECRET: 'test-secret',
    MAIL_DOMAINS: ['r0.us.ci'],
    APP_NAME: 'Henna Mail',
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  bindErrorHandler(app);
  app.route('/api/inbound', inbound);
  return { app, env, state, opts };
}

/** 官方文档 email.received 的原始结构 */
function event(over: Record<string, unknown> = {}) {
  return {
    type: 'email.received',
    created_at: '2026-02-22T23:41:12.126Z',
    data: {
      email_id: '56761188-7520-42d8-8898-ff6fc54ce618',
      created_at: '2026-02-22T23:41:11.894Z',
      from: 'onboarding@resend.dev',
      to: ['delivered@resend.dev'],
      bcc: [],
      cc: [],
      received_for: [REGISTERED],
      message_id: '<111-222-333@email.example.com>',
      subject: 'Sending this example',
      attachments: [],
      ...over,
    },
  };
}

function post(body: unknown, key = 'test-secret') {
  return new Request(`https://mail.test/api/inbound/resend?key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** 替换全局 fetch，模拟 Resend Receiving API */
function withFetch(mode: 'ok' | 'http-error' | 'throw' | 'empty' | 'forward-hints', withAttachment = false) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
    const url = String(u);
    if (mode === 'throw' && url.includes('/emails/receiving/')) throw new Error('network down');
    if (url.includes('/emails/receiving/') && url.includes('/attachments')) {
      if (mode !== 'ok' || !withAttachment) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response(JSON.stringify({
        data: [{ filename: 'ticket.png', content_type: 'image/png', download_url: 'https://dl.test/ticket.png' }],
      }), { status: 200 });
    }
    if (url.includes('https://dl.test/')) {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    }
    if (url.includes('/emails/receiving/')) {
      if (mode === 'http-error') return new Response('nope', { status: 500 });
      if (mode === 'forward-hints') {
        return new Response(JSON.stringify({
          to: ['delivered@resend.dev'],
          subject: 'Forwarded message',
          text: 'forwarded body',
          headers: {
            'Delivered-To': 'delivered@resend.dev',
            'X-Original-To': REGISTERED,
            'Received': 'from mail.example.com; for <' + REGISTERED + '>; Tue, 22 Feb 2026 23:41:11 +0000',
            'Message-ID': '<forwarded-1@email.example.com>',
          },
        }), { status: 200 });
      }
      if (mode === 'empty') {
        return new Response(JSON.stringify({ to: ['delivered@resend.dev'], headers: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({
        object: 'email',
        id: '56761188-7520-42d8-8898-ff6fc54ce618',
        from: 'onboarding@resend.dev',
        to: ['delivered@resend.dev'],
        subject: 'Sending this example',
        html: '<p>Hello from Resend</p>',
        text: 'Hello from Resend',
        // Resend 的 headers 是对象，不是数组
        headers: { 'Message-ID': '<111-222-333@email.example.com>', from: 'Acme <onboarding@resend.dev>' },
      }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const restore = () => { globalThis.fetch = original; };
  return { restore };
}

/**
 * 模拟两个不同 Resend 账号：email_id 只在 goodKey 那个账号里存在，
 * 别的 Key 一律 404。记录每次请求用的 Key，用来验证「先试哪个」。
 */
function withFetchMulti(goodKey: string, withAttachment = false) {
  const original = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
    const url = String(u);
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
    const key = auth.replace(/^Bearer\s+/, '');
    if (url.includes('/emails/receiving/')) seen.push(key);
    if (url.includes('/attachments')) {
      if (key !== goodKey || !withAttachment) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      return new Response(JSON.stringify({
        data: [{ filename: 'ticket.png', content_type: 'image/png', download_url: 'https://dl.test/ticket.png' }],
      }), { status: 200 });
    }
    if (url.includes('https://dl.test/')) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    if (url.includes('/emails/receiving/')) {
      if (key !== goodKey) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({
        object: 'email', id: '56761188-7520-42d8-8898-ff6fc54ce618',
        from: 'onboarding@resend.dev', to: ['delivered@resend.dev'],
        subject: 'Sending this example',
        html: '<p>Hello from Resend</p>', text: 'Hello from Resend',
        headers: { 'Message-ID': '<111-222-333@email.example.com>' },
      }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { seen, restore: () => { globalThis.fetch = original; } };
}

async function run(b: ReturnType<typeof build>, body: unknown, key = 'test-secret') {
  const r = await b.app.request(post(body, key), {}, b.env);
  const j = (await r.json()) as {
    ok: boolean;
    received?: number;
    results?: { status: string; reason?: string }[];
    error?: string;
    note?: string;
  };
  return { r, j };
}

// 测试 stub 没有 R2，附件落库会打一条预期的 console.error，静默掉保持输出干净
const realError = console.error;
console.error = () => undefined;

console.log('核心回归：官方 payload（转发场景）：');
{
  const b = build({ providerKey: 're_test' });
  const f = withFetch('ok');
  const { r, j } = await run(b, event());
  f.restore();
  check('HTTP 200', r.status === 200);
  check('状态 ok（不再被判无人认领）', j.results?.[0]?.status === 'ok', j.results);
  check('真的入库了', b.state.messages.length === 1);
  check('external_id = email_id', b.state.messages[0]?.external_id === '56761188-7520-42d8-8898-ff6fc54ce618');
  check('Message-ID 去掉了尖括号', b.state.messages[0]?.message_id === '111-222-333@email.example.com');
  check('回拉正文写入 text', b.state.messages[0]?.text === 'Hello from Resend');
  check('回拉正文写入 html', b.state.messages[0]?.html === '<p>Hello from Resend</p>');
  check('日志 status=ok', b.state.logs.some((l) => l.status === 'ok'));
}
{
  // 自定义域名直接收信：to 就是登记地址，received_for 为空
  const b = build();
  const f = withFetch('http-error');
  const { j } = await run(b, event({ to: [REGISTERED], received_for: [] }));
  f.restore();
  check('自定义域名（to 直接是登记地址）也能入库', j.results?.[0]?.status === 'ok');
}
{
  // cc 里才是登记地址
  const b = build();
  const f = withFetch('http-error');
  const { j } = await run(b, event({ received_for: [], cc: [REGISTERED] }));
  f.restore();
  check('cc 作为匹配候选也能入库', j.results?.[0]?.status === 'ok');
  check('cc 不污染 to_addr', !(b.state.messages[0]?.to_addr ?? '').includes(REGISTERED));
}

console.log('\n转发与主动拉取（/pull）兜底：');
{
  // webhook 没给 received_for，靠回拉 headers 里的 X-Original-To / Received for 认领
  const b = build({ providerKey: 're_test' });
  const f = withFetch('forward-hints');
  const { j } = await run(b, event({ received_for: [], cc: [] }));
  f.restore();
  check('headers 里的原收件人能救回归属匹配', j.results?.[0]?.status === 'ok', j.results);
  check('to_addr 不被兜底候选污染', !(b.state.messages[0]?.to_addr ?? '').includes(REGISTERED));
}
{
  // /pull 与 cron 伪造的事件：data 是 list API 的条目，只有 id、没有 email_id / received_for
  const b = build({ providerKey: 're_test' });
  const f = withFetch('forward-hints');
  const listItem = {
    id: '56761188-7520-42d8-8898-ff6fc54ce618',
    to: ['delivered@resend.dev'], from: 'onboarding@resend.dev',
    created_at: '2026-02-22T23:41:11.894Z', subject: 'Hello World',
    bcc: [], cc: [], message_id: '<111-222-333@email.example.com>', attachments: [],
  };
  const { j } = await run(b, { type: 'email.received', data: listItem });
  f.restore();
  check('/pull 伪造的列表对象也能入库', j.results?.[0]?.status === 'ok', j.results);
  check('正文来自回拉结果', b.state.messages[0]?.text === 'forwarded body');
}

console.log('\n0 B 空壳信补正文 + 重复日志节流（用户截图里的 bug）：');
{
  // 第一次：无 Key，只存元数据 → 0 B 空壳信
  // 第二次：Key 配好、webhook 重放 → 应当补回正文，而不是永远 duplicate
  const b = build();
  const f1 = withFetch('http-error');
  const a = await run(b, event());
  f1.restore();
  check('首次入库 ok', a.j.results?.[0]?.status === 'ok');
  check('正文是空的（0 B）', !b.state.messages[0]?.text && !b.state.messages[0]?.html);

  // 模拟「后来在设置页补了 API Key」：同一个 app / 同一份数据库状态
  b.opts.settings!.inbound_resend_api_key = 're_test';
  const b2 = b;
  const f2 = withFetch('ok');
  const c = await run(b2, event());
  f2.restore();
  check('重放时不再判 duplicate，而是 updated', c.j.results?.[0]?.status === 'updated', c.j.results);
  check('正文真的写回去了', b2.state.messages[0]?.text === 'Hello from Resend');
  check('没有重复入库', b2.state.messages.length === 1);
  check('补正文写 ok 日志', b2.state.logs.some((l) => l.reason.includes('补回正文')));
}
{
  // 已有正文的重复投递：1 小时内只留一条 duplicate 日志
  const b = build({ providerKey: 're_test' });
  const f = withFetch('ok');
  await run(b, event());
  await run(b, event());
  await run(b, event());
  await run(b, event());
  f.restore();
  const dups = b.state.logs.filter((l) => l.status === 'duplicate');
  check('4 次重复投递只留 1 条 duplicate 日志', dups.length === 1, `${dups.length} 条`);
  check('日志总量没有被刷爆', b.state.logs.length <= 3);
}
{
  // /refetch/:id 单封补正文
  const b = build({ providerKey: 're_test' });
  const f0 = withFetch('http-error');
  await run(b, event());
  f0.restore();
  const f = withFetch('ok');
  const token = await signJwt({ sub: 1, email: 'admin@r0.us.ci', role: 'admin' }, 'test-secret');
  const r = await b.app.request(
    new Request('https://mail.test/api/inbound/refetch/1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
    }),
    {}, b.env,
  );
  f.restore();
  const j = (await r.json()) as { data?: { size?: number }; error?: string };
  check('refetch 返回 200', r.status === 200, j);
  check('正文已补回', b.state.messages[0]?.text === 'Hello from Resend');
  check('没有重复入库', b.state.messages.length === 1);
  check('返回结果带 size', (j.data?.size ?? 0) > 0);
}

console.log('\n两个域名 / 两个 Resend 账号（用户截图里一堆 0 B 的根因）：');
{
  // 旧逻辑 resendKeyFromProvider 用 ORDER BY id LIMIT 1，永远拿 ACCOUNT_A，
  // 而事件来自 ACCOUNT_B → 404 → 存成 0 B 空壳信
  const b = build({ providerKeys: ['re_ACCOUNT_A', 're_ACCOUNT_B'] });
  const f = withFetchMulti('re_ACCOUNT_B');
  const a = await run(b, event());
  f.restore();
  check('第二个账号的事件也拉到了正文', b.state.messages[0]?.text === 'Hello from Resend');
  check('没有存成 0 B 空壳信', (b.state.messages[0]?.text?.length ?? 0) > 0);
  check('入库成功', a.j.results?.[0]?.status === 'ok');
  check('确实试过两个账号', f.seen.length >= 2, f.seen);
  check('最后一次用的是对的账号', f.seen[f.seen.length - 1] === 're_ACCOUNT_B');
}
{
  // 域名映射命中 → 第一次请求就用对账号，不用试错
  const b = build({
    providerKeys: ['re_ACCOUNT_A', 're_ACCOUNT_B'],
    settings: { inbound_resend_domain_keys: 'r0.us.ci=re_ACCOUNT_A, v-1.top=re_ACCOUNT_B' },
  });
  // 事件收件人是 v-1.top 域名下的地址
  const ev = event();
  ev.data.received_for = ['box@v-1.top'];
  ev.data.to = ['delivered@resend.dev'];
  const f = withFetchMulti('re_ACCOUNT_B');
  await run(b, ev);
  f.restore();
  check('映射命中：第一次就用 re_ACCOUNT_B', f.seen[0] === 're_ACCOUNT_B', f.seen);
  check('映射命中：完全没有试错其它账号', !f.seen.includes('re_ACCOUNT_A'), f.seen);
}
{
  // 附件必须用拉到正文的那个账号的 Key
  const b = build({ providerKeys: ['re_ACCOUNT_A', 're_ACCOUNT_B'] });
  const f = withFetchMulti('re_ACCOUNT_B', true);
  await run(b, event());
  f.restore();
  check('附件下载成功', b.state.atts.some((a) => a.name === 'ticket.png'));
  check('附件 Key 与正文一致', f.seen.filter((k) => k === 're_ACCOUNT_B').length >= 1);
}
{
  // 所有账号都失败：warn 要写清试过几个，且正文不被占位文案污染
  const b = build({ providerKeys: ['re_ACCOUNT_A', 're_ACCOUNT_B'] });
  const f = withFetchMulti('re_NOBODY');
  await run(b, event());
  f.restore();
  check('全部失败也不写占位正文', !b.state.messages[0]?.text && !b.state.messages[0]?.html);
  check('日志写明试过 2 个 Key', b.state.logs.some((l) => l.reason.includes('2 个 Key')), b.state.logs);
}
{
  // 设置页手填多个 Key（逗号分隔）也能进候选
  const b = build({ settings: { inbound_resend_api_key: 're_MANUAL_A, re_MANUAL_B' } });
  const f = withFetchMulti('re_MANUAL_B');
  await run(b, event());
  f.restore();
  check('手填多个 Key 也逐个试', b.state.messages[0]?.text === 'Hello from Resend');
}
{
  // config 返回账号数给设置页展示
  const b = build({ providerKeys: ['re_ACCOUNT_A', 're_ACCOUNT_B'] });
  const token = await signJwt({ sub: 1, email: 'admin@r0.us.ci', role: 'admin' }, 'test-secret');
  const r = await b.app.request(
    new Request('https://mail.test/api/inbound/config', { headers: { Authorization: `Bearer ${token}` } }),
    {}, b.env,
  );
  const j = (await r.json()) as { data?: { resendKeyCount?: number } };
  check('config 报告 2 个 Resend 账号', j.data?.resendKeyCount === 2, j.data?.resendKeyCount);
}

console.log('\n事件类型过滤：');
{
  const b = build();
  const f = withFetch('ok');
  const ev = event(); ev.type = 'email.delivered';
  const { r, j } = await run(b, ev);
  f.restore();
  check('email.delivered 不入库', j.received === 0 && b.state.messages.length === 0, j);
  check('事件类型不对也写 ignored 日志', b.state.logs.some((l) => l.status === 'ignored' && l.reason.includes('email.delivered')));
  check('仍回 200（不引发重试风暴）', r.status === 200);
}

console.log('\n降级与可观测性：');
{
  const b = build(); // 没有 providerKey，也没有 inbound_resend_api_key
  const f = withFetch('ok');
  const { j } = await run(b, event());
  f.restore();
  check('无 API Key 仍入库（只存元数据）', j.results?.[0]?.status === 'ok' && b.state.messages.length === 1);
  check('日志写明未配置 Key', b.state.logs.some((l) => l.reason.includes('未配置 Resend API Key')));
  check('正文不被占位文案污染', b.state.messages[0]?.text === null || b.state.messages[0]?.text === '');
}
{
  const b = build({ providerKey: 're_test' });
  const f = withFetch('http-error');
  const { j } = await run(b, event());
  f.restore();
  check('回拉 HTTP 500 仍入库', j.results?.[0]?.status === 'ok');
  check('日志写明回拉 HTTP 500', b.state.logs.some((l) => l.reason.includes('HTTP 500')));
}
{
  const b = build({ providerKey: 're_test' });
  const f = withFetch('throw');
  const { j } = await run(b, event());
  f.restore();
  check('回拉抛异常仍入库', j.results?.[0]?.status === 'ok');
  check('日志写明回拉失败', b.state.logs.some((l) => l.reason.includes('回拉失败')));
}
{
  const b = build({ providerKey: 're_test' });
  const f = withFetch('ok', true);
  const { j } = await run(b, event());
  f.restore();
  check('附件 download_url 下载并登记', j.results?.[0]?.status === 'ok' && b.state.atts.some((a) => a.name === 'ticket.png'));
}

console.log('\n幂等与安全：');
{
  const b = build();
  const f = withFetch('http-error');
  const a = await run(b, event());
  const c = await run(b, event());
  f.restore();
  check('首次 ok', a.j.results?.[0]?.status === 'ok');
  check('webhook 重试是 duplicate', c.j.results?.[0]?.status === 'duplicate');
  check('没有重复入库', b.state.messages.length === 1);
}
{
  const b = build();
  const f = withFetch('http-error');
  const { r, j } = await run(b, event(), 'wrong-key');
  f.restore();
  check('密钥错误 → 401', r.status === 401 && j.error === '密钥不匹配');
  check('密钥错误也写 auth 日志', b.state.logs.some((l) => l.status === 'auth'));
}
{
  const b = build();
  const f = withFetch('http-error');
  const { j } = await run(b, event({ received_for: [], cc: [] }));
  f.restore();
  check('全都不匹配 → dropped', j.results?.[0]?.status === 'dropped');
  check('日志写明尝试过的候选地址', b.state.logs.some((l) => l.reason.includes('delivered@resend.dev')));
  check('不入库', b.state.messages.length === 0);
}

console.log('\n配置页与探测：');
{
  const b = build({ providerKey: 're_test' });
  const token = 'x';
  const r = await b.app.request('https://mail.test/api/inbound/resend', {}, b.env);
  check('GET 探测返回 200', r.status === 200);
  void token;
  const cfg = await b.app.request(
    new Request('https://mail.test/api/inbound/config', { headers: { Authorization: 'Bearer admin' } }),
    {},
    b.env,
  );
  check('config 是具名路由不被通配抢走', cfg.status !== 400);
}

console.error = realError;
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) throw new Error(`${fail} 项失败`);
