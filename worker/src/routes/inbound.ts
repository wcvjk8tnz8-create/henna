/**
 * 收信通道 API
 *
 * 域名没托管到 Cloudflare 时用不上 Email Routing，改由发信商的 inbound
 * webhook 或自建接口把信送进来。这个模块提供：
 *   - 公开的 webhook 端点（带密钥）
 *   - 管理员用的配置 / 日志 / 测试 / 拉取接口
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../env';
import { ok, HttpError } from '../lib/http';
import { qAll, exec, qOne } from '../db/query';
import { getAllSettings, setSettings, isTrue } from '../db/settings';
import { authRequired, adminOnly, type AppEnv } from '../middleware/auth';
import { randomToken } from '../lib/crypto';
import { parseInbound } from '../email/parse';
import { ingestInbound } from '../email/receive';
import { INBOUND_SOURCES, type InboundSource } from '../email/types';
import { parseDomains } from '../lib/util';

type Ctx = { Bindings: Env; Variables: AppEnv['Variables'] };
const inbound = new Hono<Ctx>();

interface InboundLogRow {
  id: number;
  source: string;
  event_id: string;
  from_addr: string;
  to_addr: string;
  subject: string;
  owner_id: number | null;
  message_id: number | null;
  status: string;
  reason: string;
  created_at: number;
}

/** 常量时间比较，避免密钥被逐字节爆破 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Brevo 不签 webhook，官方给的几种加固方式都要能吃到：
 *  URL query / X-Inbound-Key / Bearer / Basic（密码部分）/ URL 内嵌 user:pass */
function providedKey(c: Context<Ctx>): string {
  const u = new URL(c.req.url);
  const q = u.searchParams.get('key') ?? '';
  const h = c.req.header('x-inbound-key') ?? '';
  const authHeader = c.req.header('authorization') ?? '';
  // 必须是真的 Bearer 才取，否则 Basic 头会被原样当成密钥传下去
  const bearer = /^Bearer\s+/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '') : '';
  let basic = '';
  if (/^Basic\s+/i.test(authHeader)) {
    try {
      const decoded = atob(authHeader.replace(/^Basic\s+/i, ''));
      basic = decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : decoded;
    } catch {
      /* 坏 base64 忽略 */
    }
  }
  // https://user:pass@host/... 形式（部分客户端会把它转成 Basic 头，这里双保险）
  const urlCred = u.password || u.username || '';
  return q || h || bearer || basic || urlCred || '';
}

function expectedKey(env: Env, settings: Record<string, string>): string {
  return settings.inbound_secret || env.JWT_SECRET;
}

/**
 * 从所有已启用的 Resend 服务商里取 API Key。
 * 不能只取 LIMIT 1 —— 两个域名分属两个 Resend 账号时，
 * 第二个账号的 email_id 用第一个账号的 Key 查必然 404，正文拉不到。
 */
export async function resendKeysFromProviders(env: Env): Promise<string[]> {
  try {
    const rows = await qAll<{ config: string }>(
      env.DB,
      "SELECT config FROM mail_provider WHERE kind = 'resend' AND enabled = 1 ORDER BY id",
    );
    const out: string[] = [];
    for (const r of rows) {
      try {
        const cfg = JSON.parse(r.config || '{}') as { apiKey?: string };
        if (cfg.apiKey) out.push(cfg.apiKey);
      } catch { /* 单条配置坏了不影响其它 */ }
    }
    return [...new Set(out)];
  } catch {
    /* 表还没建好 */
    return [];
  }
}

/** 兼容旧调用：第一个 Key */
async function resendKeyFromProvider(env: Env): Promise<string> {
  return (await resendKeysFromProviders(env))[0] ?? '';
}

/** 设置页手填的（可多个）+ 所有 Resend 服务商的 Key，去重 */
export async function collectResendKeys(env: Env, s: Record<string, string>): Promise<string[]> {
  const manual = (s.inbound_resend_api_key ?? '')
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 6);
  return [...new Set([...manual, ...(await resendKeysFromProviders(env))])];
}

/** 从已配置的 Brevo 服务商自动取 API Key —— 配过发信就能下附件 */
async function brevoKeyFromProvider(env: Env): Promise<string> {
  try {
    const rows = await qAll<{ config: string }>(
      env.DB,
      "SELECT config FROM mail_provider WHERE kind = 'brevo' AND enabled = 1 ORDER BY id LIMIT 1",
    );
    for (const r of rows) {
      const cfg = JSON.parse(r.config || '{}') as { apiKey?: string };
      if (cfg.apiKey) return cfg.apiKey;
    }
  } catch {
    /* 表还没建好 */
  }
  return '';
}

/**
 * webhook 入口层的日志。
 *
 * 之前密钥不匹配、解析不出邮件、事件类型不对都直接 return，
 * inbound_log 里一片空白 —— 用户只能看到「订阅了 email.received 却看不到信」，
 * 完全不知道卡在哪一步。现在这些「没进门」的情况也留痕。
 */
async function logWebhook(
  env: Env,
  source: string,
  status: string,
  reason: string,
  extra: { from?: string; to?: string; subject?: string; eventId?: string } = {},
): Promise<void> {
  try {
    await exec(
      env.DB,
      'INSERT INTO inbound_log (source, event_id, from_addr, to_addr, subject, owner_id, message_id, status, reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      source,
      extra.eventId ?? '',
      extra.from ?? '',
      extra.to ?? '',
      extra.subject ?? '',
      null,
      null,
      status,
      reason.slice(0, 480),
      Date.now(),
    );
  } catch {
    /* 日志表不存在（老库还没初始化）时不影响收信 */
  }
}

/* ── 公开 webhook ─────────────────────────────────────────────
 *
 * 各家配置界面都允许在 URL 里带 query，所以统一用 ?key=xxx。
 * 也支持 X-Inbound-Key / Authorization: Bearer，方便不能带 query 的场景
 * （例如 Mailgun 的 /json 后缀要求 URL 以 json 结尾）。
 *
 * 永远返回 200：Postmark 会重试 10 次、SendGrid 重试 3 天，
 * 一旦因为「地址无人认领」返回 4xx 就会引发重试风暴。
 */
async function webhookHandler(c: Context<Ctx>) {
  const source = String(c.req.param('source') ?? '').toLowerCase() as InboundSource;
  if (!INBOUND_SOURCES.includes(source) || source === 'cloudflare') {
    return c.json({ ok: false, error: '未知收信来源' }, 400);
  }

  const settings = await getAllSettings(c.env.DB);
  const given = providedKey(c);
  if (!safeEqual(given, expectedKey(c.env, settings))) {
    await logWebhook(c.env, source, 'auth', '密钥不匹配：URL 里的 ?key= 与收信通道页面显示的密钥不一致');
    return c.json({ ok: false, error: '密钥不匹配' }, 401);
  }

  // body 只能读一次，先 clone 一份留着：解析失败时用它记日志说明原因
  const rawForPeek = c.req.raw.clone();
  const mails = await parseInbound(source, c.req.raw, {
    env: c.env,
    settings,
    resendApiKeys: await resendKeysFromProviders(c.env),
    brevoApiKey: await brevoKeyFromProvider(c.env),
  });

  if (!mails.length) {
    // 可能是别的事件类型、探测请求，或 payload 结构不认识。留痕以便排查。
    let hint = '未解析出邮件';
    try {
      const peek = (await rawForPeek.json().catch(() => ({}))) as Record<string, unknown>;
      const t = typeof peek.type === 'string' ? peek.type : '';
      if (t) hint = `未解析出邮件（事件类型 ${t}，本端点只处理 email.received）`;
      else hint = '未解析出邮件（可能是服务商的验证请求或无法识别的 payload）';
    } catch {
      /* 读不到 body 就用默认提示 */
    }
    await logWebhook(c.env, source, 'ignored', hint);
    return c.json({ ok: true, received: 0, note: hint });
  }

  const results: { status: string; reason?: string; messageId?: number }[] = [];
  for (const m of mails) {
    try {
      const r = await ingestInbound(c.env, m);
      results.push({ status: r.status, reason: r.reason, messageId: r.messageId });
    } catch (e) {
      console.error('inbound ingest failed', source, e);
      results.push({ status: 'error', reason: String(e) });
    }
  }
  return c.json({ ok: true, received: mails.length, results });
}

/* 通配的 webhook 路由必须放在所有具名路由之后：
 * Hono 按注册顺序匹配，若 /:source 在前，POST /secret、/test、/pull
 * 会被当成「来源叫 secret 的 webhook」而返回 401。 */

/* ── 管理员：配置 ─────────────────────────────────────────── */
inbound.get('/config', authRequired as never, adminOnly as never, async (c) => {
  const s = await getAllSettings(c.env.DB);
  const origin = new URL(c.req.url).origin;
  const secret = expectedKey(c.env, s);
  const autoKeys = await resendKeysFromProviders(c.env);
  const autoKey = autoKeys[0] ?? '';
  const brevoAuto = await brevoKeyFromProvider(c.env);

  /* ── 域名 → 接口对照 ─────────────────────────────────────────
   * 用户常问「两个域名分别填哪个接口」。答案是：不分域名，全部共用
   * 下面这一个 URL。域名由 MX 决定交给谁收，系统再靠收件地址认领。
   * 这里把每个托管域名下已登记的地址数列出来，方便核对哪一个走哪条路。 */
  const domains = parseDomains(c.env);
  const addressRows = await qAll<{ domain: string }>(
    c.env.DB,
    'SELECT domain FROM mail_address WHERE enabled = 1',
  ).catch(() => [] as { domain: string }[]);
  const domainStats = domains.map((d) => ({
    domain: d,
    addresses: addressRows.filter((a) => (a.domain || '').toLowerCase() === d.toLowerCase()).length,
  }));
  const dupRecent = await qOne<{ n: number }>(
    c.env.DB,
    "SELECT COUNT(*) AS n FROM inbound_log WHERE status = 'duplicate' AND created_at > ?",
    Date.now() - 3600000,
  ).catch(() => null);

  const sources = [
    {
      key: 'resend',
      label: 'Resend',
      mx: '每个要收信的域名在 Resend → Domains 开启 Receiving 并加 MX（MX 优先级必须是最小数字）。若域名已有其它 MX，建议用子域；或用现有邮箱转发过来，此时原收件地址要登记到「邮箱 → 邮箱地址」',
      where: 'Webhooks 只建 1 个 endpoint，订阅 email.received —— 所有收件域名共用这一个 URL',
      note: 'webhook 只给元数据（主题里带验证码就是元数据），正文与附件要另调 API，系统会自动回拉（需 Resend API Key）。域名不写在 URL 里：系统靠 to / received_for / cc 匹配「邮箱地址」来认领收件人。建多个 endpoint 指向同一 URL 只会让每封信被投递两次，被幂等去重挡下并浪费请求',
      url: `${origin}/api/inbound/resend?key=${encodeURIComponent(secret)}`,
    },
    {
      key: 'postmark',
      label: 'Postmark',
      mx: 'MX 指向 inbound.postmarkapp.com',
      where: 'Server → Inbound → 填 Inbound webhook URL',
      note: '支持 +tag 子地址，系统会自动去掉 tag 匹配归属',
      url: `${origin}/api/inbound/postmark?key=${encodeURIComponent(secret)}`,
    },
    {
      key: 'sendgrid',
      label: 'SendGrid',
      mx: '收信子域 MX 10 指向 mx.sendgrid.net',
      where: 'Settings → Inbound Parse → Add Host & URL',
      note: '建议勾选「POST the raw, full MIME message」，字段与附件最完整',
      url: `${origin}/api/inbound/sendgrid?key=${encodeURIComponent(secret)}`,
    },
    {
      key: 'mailgun',
      label: 'Mailgun',
      mx: 'MX 指向 Mailgun 提供的接收主机',
      where: 'Routes → forward() 到下面的 URL',
      note: 'URL 末尾加 /json 可拿 JSON；不加走表单，两种都能解析',
      url: `${origin}/api/inbound/mailgun?key=${encodeURIComponent(secret)}`,
    },
    {
      key: 'brevo',
      label: 'Brevo',
      mx: '接收子域（如 reply.yourdomain.com）加两条 MX：10 inbound1.sendinblue.com. / 20 inbound2.sendinblue.com.',
      where: 'POST /v3/webhooks 建 type=inbound 的 webhook（本页下方可以一键创建）',
      note: '一次 POST 可能带多封（items 数组）；附件只有 DownloadToken，系统自动回拉；自带 Spam.Score 仅作参考',
      url: `${origin}/api/inbound/brevo?key=${encodeURIComponent(secret)}`,
    },
    {
      key: 'generic',
      label: '自建接口',
      mx: '不需要 MX',
      where: '你自己的服务器 / n8n / Zapier / curl 直接 POST',
      note: '最通用的一种，POST 一段 JSON 就能入库',
      url: `${origin}/api/inbound/generic?key=${encodeURIComponent(secret)}`,
    },
  ];

  return c.json(
    ok({
      origin,
      secret,
      customSecret: s.inbound_secret || '',
      usingJwtFallback: !s.inbound_secret,
      resendKeyConfigured: !!(s.inbound_resend_api_key || autoKey),
      resendKeyCount: (await collectResendKeys(c.env, s)).length,
      resendKeySource: s.inbound_resend_api_key ? '收信通道设置' : autoKey ? '发信服务商（自动）' : '未配置',
      brevoKeyConfigured: !!(s.inbound_brevo_api_key || brevoAuto),
      brevoKeySource: s.inbound_brevo_api_key ? '收信通道设置' : brevoAuto ? '发信服务商（自动）' : '未配置',
      brevoDomain: s.inbound_brevo_domain || '',
      pollEnabled: isTrue(s.inbound_poll_enabled),
      cloudflareRouting: true,
      /** 托管域名清单与各域名下已登记的收件地址数 */
      domains,
      domainStats,
      /** 最近 1 小时重复投递数：异常偏高多半是 Resend 建了多个 endpoint */
      duplicateRecent: dupRecent?.n ?? 0,
      sources,
    }),
  );
});

/** 重新生成 webhook 密钥（会立即使旧 URL 失效） */
inbound.post('/secret', authRequired as never, adminOnly as never, async (c) => {
  const secret = randomToken(18);
  await setSettings(c.env.DB, { inbound_secret: secret });
  return c.json(ok({ secret }));
});

/** 入站日志 */
inbound.get('/log', authRequired as never, adminOnly as never, async (c) => {
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 30)));
  const rows = await qAll<InboundLogRow>(
    c.env.DB,
    'SELECT * FROM inbound_log ORDER BY id DESC LIMIT ?',
    limit,
  ).catch(() => [] as InboundLogRow[]);
  return c.json(ok(rows));
});

/** 端到端测试：走自建接口那条链路，验证归属匹配 / AI 侦测 / 入库 / 分发 */
inbound.post('/test', authRequired as never, adminOnly as never, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { to?: string; spam?: boolean };
  const s = await getAllSettings(c.env.DB);
  const to = body.to || (await qOne<{ address: string }>(
    c.env.DB,
    'SELECT address FROM mail_address WHERE enabled = 1 ORDER BY id LIMIT 1',
  ).catch(() => null))?.address;
  if (!to) throw new HttpError('没有可用的邮箱地址，请先在「邮箱 → 邮箱地址」创建一个');

  const spam = body.spam === true;
  const mail = {
    from: spam ? 'winner@promo-deals.example' : 'test@example.com',
    fromName: spam ? 'Prize Team' : 'Henna 测试',
    to: [to],
    subject: spam
      ? 'Congratulations! You have WON a FREE gift!!! Act now'
      : '收信通道测试 · 这封信来自发信商 webhook',
    text: spam
      ? 'Limited time offer, claim your prize. 100% free, guaranteed return. Click here now!'
      : '如果你在收件箱（或垃圾箱）看到这封信，说明收信通道已打通。',
    messageId: `test-${Date.now()}-${randomToken(4)}@henna.local`,
    eventId: `test-${Date.now()}-${randomToken(4)}`,
    source: 'generic',
  };
  const r = await ingestInbound(c.env, { ...mail, size: mail.text.length });
  return c.json(ok({ ...r, to, note: r.status === 'ok' ? '已入库，去收件箱/垃圾箱查看' : r.reason }));
});

/**
 * 主动拉取：Resend 会把收到的邮件存起来，即使 webhook 没配或端点挂了。
 * 调 GET /emails/receiving 拉列表，逐封回拉正文入库。
 * 去重靠 email_id → external_id，重复执行不会重复入库。
 */
inbound.post('/pull', authRequired as never, adminOnly as never, async (c) => {
  const s = await getAllSettings(c.env.DB);
  const keys = await collectResendKeys(c.env, s);
  if (!keys.length) throw new HttpError('未配置 Resend API Key：在收信通道填写，或先添加一个 Resend 发信服务商');

  const body = (await c.req.json().catch(() => ({}))) as { limit?: number };
  const limit = Math.min(50, Math.max(1, Number(body.limit ?? 20)));
  const out: { id: string; status: string; reason?: string }[] = [];
  let fetched = 0;
  let hasMore = false;
  const errors: string[] = [];

  /* 两个域名分属两个 Resend 账号时，各自拉各自的列表。
   * email_id 只在自己账号里有效，用错账号的 Key 会 404。 */
  for (const key of keys) {
    let j: { data?: Record<string, unknown>[]; has_more?: boolean };
    try {
      const r = await fetch(`https://api.resend.com/emails/receiving?limit=${limit}`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) { errors.push(`账号 HTTP ${r.status}`); continue; }
      j = (await r.json()) as typeof j;
    } catch (e) {
      errors.push(String(e).slice(0, 60));
      continue;
    }
    fetched += j.data?.length ?? 0;
    hasMore = hasMore || !!j.has_more;
    for (const e of j.data ?? []) {
      const id = String(e.id ?? '');
      if (!id) continue;
      // 伪造一封和 webhook 等价的事件，复用同一个解析器（含正文/附件回拉）
      const fake = new Request('https://local/api/inbound/resend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'email.received', data: e }),
      });
      const mails = await parseInbound('resend', fake, {
        env: c.env, settings: s, resendApiKeys: keys, preferredResendKey: key,
      });
      for (const m of mails) {
        const res = await ingestInbound(c.env, m);
        out.push({ id, status: res.status, reason: res.reason });
      }
    }
  }
  if (!out.length && errors.length) throw new HttpError(`Resend 拉取失败：${errors.join(' / ')}`);
  return c.json(ok({ fetched, accounts: keys.length, hasMore, results: out, errors }));
});

/**
 * 单封补正文：把「0 B 空壳信」重新从 Resend 拉回来。
 *
 * 复用 parseInbound('resend') 的回拉逻辑（正文 + 附件），但**不走
 * ingestInbound** —— 这封信已经入库了，不需要再跑归属匹配 / AI 侦测 /
 * 规则分发，否则会重复推送。只 UPDATE 正文、附件与 size。
 *
 * 权限：管理员可补任意信，普通用户只能补自己的。
 */
inbound.post('/refetch/:id', authRequired as never, async (c) => {
  const user = c.get('user') as { id: number; role: string };
  const id = Number(c.req.param('id'));
  const row = await qOne<{
    id: number; user_id: number; external_id: string | null; message_id: string | null;
    from_addr: string; to_addr: string; subject: string; direction: string;
  }>(c.env.DB, 'SELECT * FROM mail_message WHERE id = ?', id);
  if (!row) throw new HttpError('邮件不存在', 404);
  if (user.role !== 'admin' && row.user_id !== user.id) throw new HttpError('无权操作', 403);
  if (row.direction !== 'in') throw new HttpError('只有收到的邮件才需要回拉正文');
  const ext = row.external_id || '';
  if (!ext) throw new HttpError('这封邮件没有服务商事件 ID，无法回拉正文');

  const st = await getAllSettings(c.env.DB);
  const keys = await collectResendKeys(c.env, st);
  if (!keys.length) {
    throw new HttpError('未配置 Resend API Key：在「收信通道」填写，或先添加一个 Resend 发信服务商');
  }

  const fake = new Request('https://local/api/inbound/resend', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'email.received',
      data: {
        email_id: ext,
        from: row.from_addr,
        to: row.to_addr.split(','),
        subject: row.subject,
        message_id: row.message_id ?? undefined,
      },
    }),
  });
  const mails = await parseInbound('resend', fake, {
    env: c.env,
    settings: st,
    resendApiKeys: keys,
  });
  const m = mails[0];
  const text = m?.text ?? '';
  const html = m?.html ?? '';
  if (!text.trim() && !html.trim()) {
    throw new HttpError(
      m?.warning ? `回拉失败：${m.warning}` : 'Resend 没有返回正文，可能这封信本身就没有内容',
    );
  }

  await exec(
    c.env.DB,
    'UPDATE mail_message SET text_body = ?, html_body = ?, size = ? WHERE id = ?',
    text || null,
    html || null,
    text.length + html.length,
    id,
  );
  await logWebhook(c.env, 'resend', 'ok', `手动补回正文（${text.length + html.length} B）`, {
    eventId: ext,
    to: row.to_addr,
    subject: row.subject,
  });
  return c.json(ok({
    id,
    size: text.length + html.length,
    warning: m?.warning ?? '',
    note: '正文已补回，刷新邮件详情即可看到',
  }));
});

/**
 * 一键创建 Brevo inbound webhook。
 *
 * Brevo 的 inbound parsing 不能只在后台填个 URL 就完事 —— 要调
 * POST /v3/webhooks 建一条 type=inbound、订阅 inboundEmailProcessed 的
 * webhook，并指定接收子域。这里把这一步做成按钮。
 * 先查已有 webhook，避免重复创建（Brevo 账户上限 40 条）。
 */
inbound.post('/brevo/setup', authRequired as never, adminOnly as never, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { domain?: string; apiKey?: string };
  const s = await getAllSettings(c.env.DB);
  const key = body.apiKey || s.inbound_brevo_api_key || (await brevoKeyFromProvider(c.env));
  if (!key) {
    throw new HttpError('未配置 Brevo API Key：在收信通道填写，或先添加一个 Brevo 发信服务商');
  }
  const domain = (body.domain || s.inbound_brevo_domain || '').trim().toLowerCase();
  if (!domain || !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(domain)) {
    throw new HttpError('请填接收子域，例如 reply.yourdomain.com');
  }

  const url = `${new URL(c.req.url).origin}/api/inbound/brevo?key=${encodeURIComponent(expectedKey(c.env, s))}`;
  const headers = { 'api-key': key, accept: 'application/json' };

  // 先查重
  let existingId = '';
  try {
    const list = await fetch('https://api.brevo.com/v3/webhooks', {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (list.ok) {
      const j = (await list.json()) as {
        webhooks?: { id?: number | string; url?: string; type?: string }[];
      };
      const arr = Array.isArray(j) ? (j as unknown as { id?: number | string; url?: string }[]) : j.webhooks ?? [];
      const hit = arr.find((w) => w.url === url);
      if (hit?.id != null) existingId = String(hit.id);
    }
  } catch {
    /* 查重失败不影响创建 */
  }
  if (existingId) {
    await setSettings(c.env.DB, { inbound_brevo_domain: domain });
    return c.json(ok({ created: false, id: existingId, url, domain, note: '已存在同地址的 webhook，无需重复创建' }));
  }

  const r = await fetch('https://api.brevo.com/v3/webhooks', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'inbound',
      events: ['inboundEmailProcessed'],
      url,
      domain,
      description: 'Henna Mail inbound parsing',
    }),
    signal: AbortSignal.timeout(10000),
  });
  const text = await r.text();
  if (!r.ok) {
    throw new HttpError(
      `Brevo 返回 HTTP ${r.status}：${text.slice(0, 200)}。若提示 inbound 不可用，说明该账户/计划尚未开通 Inbound Parsing`,
    );
  }
  let id = '';
  try {
    id = String((JSON.parse(text) as { id?: number | string }).id ?? '');
  } catch {
    /* 有些版本只返回 201 无 body */
  }
  await setSettings(c.env.DB, { inbound_brevo_domain: domain });
  return c.json(
    ok({
      created: true,
      id,
      url,
      domain,
      note: 'webhook 已创建；别忘了给接收子域加上两条 MX 记录',
    }),
  );
});

/** 定时拉取（cron 调用），失败不影响日常维护任务 */
export async function pollInbound(env: Env): Promise<{ fetched: number; skipped?: string }> {
  const s = await getAllSettings(env.DB);
  if (!isTrue(s.inbound_poll_enabled)) return { fetched: 0, skipped: '未开启' };
  const keys = await collectResendKeys(env, s);
  if (!keys.length) return { fetched: 0, skipped: '未配置 Resend API Key' };
  let n = 0;
  const skipped: string[] = [];
  /* 每个账号各拉各的列表：email_id 只在自己账号里有效 */
  for (const key of keys) {
    try {
      const r = await fetch('https://api.resend.com/emails/receiving?limit=20', {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) { skipped.push(`账号 HTTP ${r.status}`); continue; }
      const j = (await r.json()) as { data?: Record<string, unknown>[] };
      for (const e of j.data ?? []) {
        const fake = new Request('https://local/api/inbound/receiving', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'email.received', data: e }),
        });
        const mails = await parseInbound('resend', fake, {
          env, settings: s, resendApiKeys: keys, preferredResendKey: key,
        });
        for (const m of mails) {
          const res = await ingestInbound(env, m);
          if (res.status === 'ok' || res.status === 'updated') n++;
        }
      }
    } catch (e) {
      skipped.push(String(e).slice(0, 60));
    }
  }
  return { fetched: n, ...(skipped.length ? { skipped: skipped.join(' / ') } : {}) };
}

/* ── 公开 webhook（放最后，避免抢走上面的具名路由） ─────────── */
inbound.post('/:source/json', webhookHandler as never);
inbound.post('/:source', webhookHandler as never);
// 有些服务商配置时会先 GET 探测 URL
inbound.get('/:source/json', () => new Response('ok', { status: 200 }));
inbound.get('/:source', () => new Response('ok', { status: 200 }));

export default inbound;
