/**
 * 「快速上手」状态接口测试。
 *
 * 针对 TG 群里的三条真实反馈，验证系统能主动把话说清楚：
 *  - 能收不能发 → canSend=false / onlySelfTest 要能识别出来
 *  - 不知道发给谁 → recentContacts 要从日志里提取、去重、排除自己
 *  - 进垃圾箱 → deliverability 提示要带上发件域名与 DNS 说明
 */
export {};

import { Hono } from 'hono';
import setupRoute from '../routes/setup';
import { bindErrorHandler } from '../lib/http';
import { signJwt } from '../lib/jwt';
import type { Env } from '../env';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`, extra ? JSON.stringify(extra) : ''); }
}

interface Fixture {
  addresses: string[];
  providers: string[];
  logs: { to_addr: string; created_at: number }[];
  sentCount: number;
  domainVerified: string;
}

function makeDb(fx: Fixture) {
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) { args = a; return this; },
        async first<T>(): Promise<T | null> {
          if (sql.includes('FROM user WHERE id')) {
            return {
              id: 1, email: 'admin@r0.us.ci', role: 'admin', quota: 50, used: 0,
            } as T;
          }
          if (sql.includes('COUNT(*) AS n')) return { n: fx.sentCount } as T;
          if (sql.includes('SELECT value FROM setting')) {
            return (fx.domainVerified ? { value: fx.domainVerified } : null) as T | null;
          }
          return null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          if (sql.includes('FROM mail_address WHERE user_id')) {
            return { results: fx.addresses.map((address) => ({ address })) as T[] };
          }
          if (sql.includes('FROM mail_provider WHERE enabled')) {
            return { results: fx.providers.map((kind) => ({ kind })) as T[] };
          }
          if (sql.includes("status = 'success' ORDER BY created_at DESC")) {
            return { results: fx.logs as T[] };
          }
          return { results: [] as T[] };
        },
        async run() { return { meta: { changes: 1 } }; },
      };
      return stmt;
    },
  };
  return db;
}

const SECRET = 'web3hennamail';

async function status(fx: Partial<Fixture> = {}) {
  const full: Fixture = {
    addresses: ['admin@r0.us.ci'],
    providers: [],
    logs: [],
    sentCount: 0,
    domainVerified: 'false',
    ...fx,
  };
  const env = {
    DB: makeDb(full),
    JWT_SECRET: SECRET,
    MAIL_DOMAINS: ['r0.us.ci', 'v-1.top'],
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  bindErrorHandler(app);
  app.route('/api/setup', setupRoute);
  const token = await signJwt({ sub: 1, email: 'admin@r0.us.ci', role: 'admin' }, SECRET);
  const r = await app.request(
    new Request('https://mail.test/api/setup/status', {
      headers: { Authorization: `Bearer ${token}` },
    }),
    {},
    env,
  );
  const j = (await r.json()) as {
    ok: boolean;
    data?: {
      completed: number;
      total: number;
      canSend: boolean;
      hasAddress: boolean;
      onlySelfTest: boolean;
      realProviderCount: number;
      providerKinds: string[];
      steps: { key: string; done: boolean; hint: string }[];
      recentContacts: { email: string }[];
      deliverability: { hints: string[]; localDomain: boolean; fromDomain: string };
    };
  };
  return { r, d: j.data! };
}

const done = (d: Awaited<ReturnType<typeof status>>['d'], key: string) =>
  d.steps.find((s) => s.key === key)?.done ?? false;
const hint = (d: Awaited<ReturnType<typeof status>>['d'], key: string) =>
  d.steps.find((s) => s.key === key)?.hint ?? '';

console.log('快速上手状态：');
{
  const { r, d } = await status();
  check('接口 200 且带鉴权', r.status === 200 && d.completed === 1, { status: r.status, d });
  check('没服务商 → canSend=false', d.canSend === false);
  check('没服务商 → 第 2 步未完成', !done(d, 'provider'));
  check('提示里说清「Henna Mail 自己不投递」', hint(d, 'provider').includes('不投递'));
  check('已建好地址 → 第 1 步完成', done(d, 'address'));
  check('未发过信 → 第 4 步未完成', !done(d, 'send'));
  check('四步齐全', d.total === 4 && d.steps.length === 4);
}
{
  const { d } = await status({ providers: ['noop'] });
  check('只有自测通道 → onlySelfTest=true', d.onlySelfTest === true);
  check('只有自测通道 → 仍然 canSend=false', d.canSend === false);
  check('自测通道提示写明「不会真的发」', hint(d, 'provider').includes('不会真的'));
}
{
  const { d } = await status({ providers: ['resend', 'brevo'] });
  check('两个真实服务商 → canSend=true', d.canSend === true && d.realProviderCount === 2);
  check('providerKinds 去重且完整', d.providerKinds.includes('resend') && d.providerKinds.includes('brevo'));
  check('第 2 步完成', done(d, 'provider'));
}
{
  const { d } = await status({ addresses: [], providers: ['resend'] });
  check('没地址 → hasAddress=false 且第 1 步未完成', d.hasAddress === false && !done(d, 'address'));
}
{
  const { d } = await status({ providers: ['resend'], domainVerified: 'true' });
  check('勾选域名验证 → 第 3 步完成', done(d, 'domain'));
  check('送达率提示仍给出 4 条', d.deliverability.hints.length === 4);
  check('识别出发件域名属于托管域名', d.deliverability.localDomain === true && d.deliverability.fromDomain === 'r0.us.ci');
  check('提示里点明 SPF/DKIM/DMARC', d.deliverability.hints.some((h) => h.includes('SPF') && h.includes('DMARC')));
}
{
  const { d } = await status({ providers: ['resend'], sentCount: 7 });
  check('发过信 → 第 4 步完成', done(d, 'send') && hint(d, 'send').includes('7'));
}
{
  const now = Date.now();
  const { d } = await status({
    providers: ['resend'],
    logs: [
      { to_addr: 'friend@gmail.com', created_at: now },
      { to_addr: 'friend@gmail.com, boss@corp.com', created_at: now - 1000 },
      { to_addr: 'admin@r0.us.ci', created_at: now - 2000 },
      { to_addr: 'not-an-email', created_at: now - 3000 },
      { to_addr: 'x@y.com', created_at: now - 4000 },
    ],
  });
  const emails = d.recentContacts.map((c) => c.email);
  check('从日志提取联系人', emails.includes('friend@gmail.com') && emails.includes('boss@corp.com'));
  check('同一联系人去重', emails.filter((e) => e === 'friend@gmail.com').length === 1);
  check('排除自己的发件地址', !emails.includes('admin@r0.us.ci'));
  check('过滤非法邮箱', !emails.includes('not-an-email') && emails.includes('x@y.com'));
  check('按最近使用排序', emails[0] === 'friend@gmail.com');
}
{
  const { d } = await status({ providers: ['resend'] });
  const many = Array.from({ length: 20 }, (_, i) => ({
    to_addr: `u${i}@example.com`,
    created_at: Date.now() - i,
  }));
  const { d: d2 } = await status({ providers: ['resend'], logs: many });
  check('联系人最多 10 个', d2.recentContacts.length === 10 && d.recentContacts.length === 0);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) throw new Error(`${fail} 项失败`);
