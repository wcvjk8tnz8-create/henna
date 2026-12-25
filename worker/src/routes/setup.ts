import { Hono } from 'hono';
import type { Env } from '../env';
import { ok } from '../lib/http';
import { authRequired, type AppEnv } from '../middleware/auth';
import { qAll, qOne } from '../db/query';
import { parseDomains } from '../lib/util';
import { getSetting, isTrue } from '../db/settings';

const setup = new Hono<{ Bindings: Env; Variables: AppEnv['Variables'] }>();

/**
 * 「快速上手」状态。
 *
 * 起因是 TG 群里几条真实反馈：
 *   「能收邮件，发不了邮件」→ 其实只是没配发信服务商，但界面一个字都没提示
 *   「感觉能发邮件也不知道发给谁」→ 收件人框只有一行 label，没有联系人
 *   「发邮件都进垃圾箱了」→ 不知道要在发信商后台验证域名 / 配 SPF·DKIM·DMARC
 *
 * 这个接口把这些「人需要被告知的事」一次性给到前端：
 * 哪些步骤完成了、还差什么、最近联系过谁、送达率要注意什么。
 * 全是只读查询，任何异常都降级成空值，绝不因为引导页挂掉影响主流程。
 */
interface Contact {
  email: string;
  lastAt: number;
}

interface Step {
  key: string;
  title: string;
  done: boolean;
  hint: string;
}

function safe<T>(p: Promise<T>, fallback: T): Promise<T> {
  return p.catch(() => fallback);
}

/** 从发信日志里提取「最近联系过的人」，比让用户凭空想收件人靠谱 */
async function recentContacts(env: Env, userId: number, mine: string[]): Promise<Contact[]> {
  const rows = await safe(
    qAll<{ to_addr: string; created_at: number }>(
      env.DB,
      "SELECT to_addr, created_at FROM mail_log WHERE user_id = ? AND status = 'success' ORDER BY created_at DESC LIMIT 120",
      userId,
    ),
    [],
  );
  const self = new Set(mine.map((x) => x.toLowerCase()));
  const map = new Map<string, number>();
  for (const r of rows) {
    for (const raw of String(r.to_addr ?? '').split(/[\s,;]+/)) {
      const e = raw.trim().toLowerCase();
      if (!e || !e.includes('@') || self.has(e)) continue;
      // 简单校验，避免把日志里的错误信息当邮箱
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) continue;
      if (!map.has(e)) map.set(e, r.created_at);
    }
  }
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([email, lastAt]) => ({ email, lastAt }));
}

setup.get('/status', authRequired, async (c) => {
  const env = c.env;
  const user = c.get('user');
  const domains = parseDomains(env);

  const myAddresses = await safe(
    qAll<{ address: string }>(env.DB, 'SELECT address FROM mail_address WHERE user_id = ? ORDER BY id', user.id),
    [],
  ).then((r) => r.map((x) => x.address));

  const providerRows = await safe(
    qAll<{ kind: string }>(env.DB, 'SELECT kind FROM mail_provider WHERE enabled = 1'),
    [],
  );
  const realProviderCount = providerRows.filter((p) => p.kind !== 'noop').length;
  const onlySelfTest = providerRows.length > 0 && realProviderCount === 0;

  const sentRow = await safe(
    qOne<{ n: number }>(
      env.DB,
      "SELECT COUNT(*) AS n FROM mail_log WHERE user_id = ? AND status = 'success'",
      user.id,
    ),
    null,
  );
  const sentCount = sentRow?.n ?? 0;

  const contacts = await recentContacts(env, user.id, myAddresses);
  const domainVerified = isTrue(await safe(getSetting(env.DB, 'setup_domain_verified'), 'false'));

  // 发件域名是不是本地托管域名 —— 决定要不要提醒去发信商后台验证
  const fromDomain = myAddresses[0]?.split('@')[1] ?? '';
  const localDomain = !!fromDomain && domains.some((d) => {
    const plain = d.replace(/^\*\./, '');
    return fromDomain === plain || fromDomain.endsWith(`.${plain}`);
  });

  const canSend = realProviderCount > 0;
  const steps: Step[] = [
    {
      key: 'address',
      title: '有一个自己的邮箱地址',
      done: myAddresses.length > 0,
      hint: myAddresses.length
        ? `已有 ${myAddresses.length} 个：${myAddresses.slice(0, 2).join('、')}${myAddresses.length > 2 ? '…' : ''}`
        : '到「邮箱 → 邮箱地址」建一个，它就是别人看到的发件人',
    },
    {
      key: 'provider',
      title: '接上发信服务商',
      done: canSend,
      hint: !providerRows.length
        ? '还没配。Henna Mail 自己不投递邮件，要借 Resend / Brevo 这类服务把信送出去'
        : onlySelfTest
          ? '现在只有「自测通道」，它不会真的把信发出去 —— 加一个真实服务商才能发信'
          : `已接入 ${realProviderCount} 个真实服务商`,
    },
    {
      key: 'domain',
      title: '在发信商后台验证发件域名',
      done: domainVerified,
      hint: localDomain
        ? `发件域名 ${fromDomain} 需要到发信商后台添加并配好 SPF / DKIM / DMARC，否则很容易进垃圾箱`
        : '到发信商后台验证你的发件域名，配好 SPF / DKIM / DMARC，否则很容易进垃圾箱',
    },
    {
      key: 'send',
      title: '发出第一封信',
      done: sentCount > 0,
      hint: sentCount ? `已成功发出 ${sentCount} 封` : '先给自己或朋友发一封测试信，确认真的能收到',
    },
  ];

  const deliverability = {
    /** 纯提示，无法真查 DNS；但不配域名验证是「进垃圾箱」最常见的原因 */
    needsDomainVerify: !domainVerified,
    localDomain,
    fromDomain,
    hints: [
      '发件人要用你已经在发信商后台验证过的域名，别用 workers.dev、qq.com、gmail.com 这类不属于你的地址',
      '在发信商后台按它给的值添加 SPF / DKIM / DMARC 三条 DNS 记录，等生效后再发',
      '第一封先发给自己，看看是进收件箱还是垃圾箱；内容别一上来就放大量链接、全大写或「免费中奖」这类词',
      'Resend / Brevo 都能看到每封信的投递日志，被拒收时去那里看具体原因最准',
    ],
  };

  return c.json(
    ok({
      role: user.role,
      domains,
      myAddresses,
      hasAddress: myAddresses.length > 0,
      providerCount: providerRows.length,
      realProviderCount,
      providerKinds: [...new Set(providerRows.map((p) => p.kind))],
      onlySelfTest,
      canSend,
      sentCount,
      recentContacts: contacts,
      domainVerified,
      deliverability,
      steps,
      completed: steps.filter((s) => s.done).length,
      total: steps.length,
    }),
  );
});

export default setup;
