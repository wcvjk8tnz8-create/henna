/**
 * 各家发信商 inbound webhook 的 payload → 统一 InboundMail。
 *
 * 域名没托管到 Cloudflare 时用不上 Email Routing，就靠这几条路收信。
 * 每家的格式都不一样（JSON / multipart / 表单 / 只给元数据要回拉），
 * 全部在这里消化，后面的入库逻辑只认一个结构。
 *
 * 支持的来源：
 *   resend    JSON 事件 email.received，需回拉 Receiving API 拿正文
 *   postmark  JSON（From / TextBody / HtmlBody / Attachments）
 *   sendgrid  multipart/form-data（可选原始 MIME 在 email 字段）
 *   mailgun   表单或 JSON（URL 末尾加 /json），message-headers 里翻 Message-ID
 *   generic   自建接口，最简 JSON，给 curl / n8n / 自己的服务器用
 */
import PostalMime from 'postal-mime';
import type { Env } from '../env';
import type { SettingsMap } from '../db/settings';
import {
  extractEmail,
  extractName,
  toRecipients,
  type InboundAttachment,
  type InboundMail,
  type InboundSource,
} from './types';

export interface ParseContext {
  env: Env;
  settings: SettingsMap;
  /** 从已配置的 Resend 服务商自动取到的 API Key（单个，兼容旧调用） */
  resendApiKey?: string;
  /**
   * 多个 Resend 账号时的候选 Key 列表。
   * 两个域名分属不同 Resend 账号时，email_id 只在自己账号里有效，
   * 必须逐个试才能拉到正文（否则用错账号的 Key → 404 → 0 B 空壳信）。
   */
  resendApiKeys?: string[];
  /** 主动拉取时已知这条列表来自哪个账号，跳过试错 */
  preferredResendKey?: string;
  /** 从已配置的 Brevo 服务商自动取到的 API Key（下载附件要用） */
  brevoApiKey?: string;
}

const MAX_ATTACHMENT = 8 * 1024 * 1024;

/** base64 → ArrayBuffer，兼容 data: URL 前缀与 urlsafe 变体 */
export function b64ToBuffer(s: string): ArrayBuffer {
  const clean = s.replace(/^data:[^,]*base64,/, '').replace(/-/g, '+').replace(/_/g, '/').trim();
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function str(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/**
 * 从各家返回的 headers 里找某个头。
 * Mailgun 是 [[name, value]] 数组 / [{Name, Value}]；
 * Resend Receiving API 返回的是普通对象 { "Message-ID": "...", from: "..." }。
 * 三种形态都要吃，否则 Resend 回拉后 Message-ID 永远取不到。
 */
function headerFrom(headers: unknown, name: string): string {
  const target = name.toLowerCase();
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (Array.isArray(h) && h.length >= 2 && str(h[0]).toLowerCase() === target) return str(h[1]);
      if (h && typeof h === 'object') {
        const o = h as Record<string, unknown>;
        if (str(o.Name ?? o.name ?? o.key).toLowerCase() === target) return str(o.Value ?? o.value);
      }
    }
    return '';
  }
  if (headers && typeof headers === 'object') {
    const o = headers as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) {
      if (k.toLowerCase() === target) return str(v);
    }
  }
  return '';
}

/** RFC Message-ID 统一去掉尖括号，避免 webhook 与回拉结果口径不一致导致去重失效 */
function normMessageId(v: string): string {
  return v.trim().replace(/^<|>$/g, '');
}

/** 原始 RFC 5322 MIME → InboundMail */
async function fromRawMime(raw: ArrayBuffer | string, source: InboundSource, fallback: Partial<InboundMail> = {}): Promise<InboundMail> {
  const buf = typeof raw === 'string' ? new TextEncoder().encode(raw).buffer : raw;
  const p = (await PostalMime.parse(buf)) as {
    from?: { name?: string; address?: string };
    to?: { name?: string; address?: string }[];
    subject?: string;
    html?: string;
    text?: string;
    messageId?: string;
    attachments?: { filename: string; mimeType: string; content: ArrayBuffer }[];
  };
  return {
    from: extractEmail(p.from?.address) || fallback.from || '',
    fromName: p.from?.name || fallback.fromName || '',
    to: toRecipients(p.to?.map((t) => t.address ?? ''), fallback.to),
    subject: p.subject || fallback.subject || '(无主题)',
    text: p.text ?? fallback.text ?? '',
    html: p.html ?? fallback.html ?? '',
    messageId: p.messageId || fallback.messageId,
    eventId: fallback.eventId,
    attachments: (p.attachments ?? []).map((a) => ({
      filename: a.filename || 'file',
      contentType: a.mimeType || 'application/octet-stream',
      content: a.content,
    })),
    size: buf.byteLength,
    source,
  };
}

/** 读 body 成 JSON 对象，坏 JSON 返回空对象而不是抛异常 */
async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const j = (await req.json()) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 读成普通对象：multipart / urlencoded / JSON 通吃 */
async function readFields(req: Request): Promise<{ fields: Record<string, unknown>; files: Map<string, File> }> {
  const fields: Record<string, unknown> = {};
  const files = new Map<string, File>();
  const ct = req.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    return { fields: await readJson(req), files };
  }
  try {
    const fd = await req.formData();
    fd.forEach((v, k) => {
      if (typeof v === 'string') fields[k] = v;
      else files.set(k, v as File);
    });
  } catch {
    // 有些服务商用纯 urlencoded 但 content-type 缺失，手动兜一层
    try {
      const t = await req.text();
      for (const [k, v] of new URLSearchParams(t)) fields[k] = v;
    } catch {
      /* 忽略 */
    }
  }
  return { fields, files };
}

/**
 * 从回拉到的 headers 里补出「原收件人」。
 *
 * Resend 的 list / retrieve API 不像 webhook 那样给 received_for，
 * 转发场景只靠 list.to 会拿到 Resend 入站地址，归属匹配照样失败。
 * 官方 received_for 本来就是从 Received 头的 for 子句取的，这里自己兜一遍。
 */
function recipientHintsFromHeaders(headers: unknown): string[] {
  const out: string[] = [];
  for (const name of ['delivered-to', 'x-original-to', 'x-forwarded-to', 'envelope-to', 'to']) {
    const v = headerFrom(headers, name);
    if (v) out.push(...toRecipients(v));
  }
  const received = headerFrom(headers, 'received');
  if (received) {
    for (const m of received.matchAll(/for\s*<([^>]+)>|for\s+([^\s;,]+@[^\s;,]+)/gi)) {
      const a = extractEmail(m[1] ?? m[2] ?? '');
      if (a) out.push(a);
    }
  }
  return toRecipients(out);
}

/** 汇总所有可用的 Resend API Key（去重，不泄露到日志/返回值） */
export function resendKeyCandidates(ctx: ParseContext): string[] {
  const raw = [
    ...(ctx.settings.inbound_resend_api_key ?? '').split(/[\s,;]+/),
    ...(ctx.resendApiKeys ?? []),
    ctx.resendApiKey ?? '',
    ...(ctx.preferredResendKey ? [ctx.preferredResendKey] : []),
    ...(ctx.settings.inbound_resend_domain_keys ?? '')
      .split(/[\s,;]+/)
      .map((p) => p.split('=')[1] ?? '')
      .filter(Boolean),
  ];
  return [...new Set(raw.map((k) => k.trim()).filter((k) => k.length > 6))];
}

/**
 * 排序：域名精确映射 > 主动拉取时已知的来源账号 > 其余候选。
 * 映射格式（设置页）：`r0.us.ci=re_aaa, v-1.top=re_bbb`
 */
export function orderResendKeys(keys: string[], ctx: ParseContext, mail: InboundMail): string[] {
  const mapped = new Map<string, string>();
  for (const pair of (ctx.settings.inbound_resend_domain_keys ?? '').split(/[\s,;]+/)) {
    const [d, k] = pair.split('=');
    if (d && k) mapped.set(d.trim().toLowerCase(), k.trim());
  }
  const domains = [...(mail.matchCandidates ?? []), ...toRecipients(mail.to)]
    .map((a) => a.split('@')[1]?.toLowerCase() ?? '')
    .filter(Boolean);
  const preferred = domains.map((d) => mapped.get(d)).find((k): k is string => !!k && keys.includes(k));
  const head = [preferred, ctx.preferredResendKey].filter(
    (k): k is string => !!k && keys.includes(k),
  );
  return [...new Set([...head, ...keys])];
}

/* ── Resend ──────────────────────────────────────────────────
 * webhook 只有元数据，正文和附件要分别调 API 拉。
 *
 * ⚠ 关键（官方文档 email.received）：
 *   data.to             = Resend 分配给你的**入站地址**（如 delivered@resend.dev）
 *   data.received_for   = 邮件原本发给谁，取自 Received 头的 for 子句
 * 转发场景里 to 永远不是用户在系统里登记的邮箱地址。之前只拿 to 做归属匹配，
 * 结果每封信都被判「收件地址无人认领」丢弃 —— 表现就是「订阅了 email.received
 * 却一封都看不到，只有 resend 通道有问题」。现在两者都进候选集。
 */
async function parseResend(req: Request, ctx: ParseContext): Promise<InboundMail[]> {
  const body = await readJson(req);
  const eventType = str(body.type);
  // 一个 endpoint 常同时订阅 sent / delivered / bounced 等事件，它们也带 email_id。
  // 不区分的话会把发信回执当成收到的邮件入库。
  if (eventType && eventType !== 'email.received') return [];
  // 兼容直接 POST data 对象和包在事件里的两种写法
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
  const emailId = str(data.email_id ?? data.id);
  if (!emailId) return [];

  // to / received_for / cc / bcc 都可能是数组或逗号串，统一并成一个候选集。
  // cc、bcc 也纳入归属匹配：转发时原收件人常常落在 cc 里。
  const recipientCandidates = (...vals: unknown[]) => toRecipients(...vals);
  const base: InboundMail = {
    from: extractEmail(str(data.from)),
    fromName: extractName(str(data.from)),
    to: recipientCandidates(data.to, data.received_for),
    matchCandidates: recipientCandidates(data.to, data.received_for, data.cc, data.bcc),
    subject: str(data.subject) || '(无主题)',
    text: '',
    html: '',
    messageId: normMessageId(str(data.message_id)) || undefined,
    eventId: emailId,
    source: 'resend',
  };
  const warnings: string[] = [];

  /* ── 多账号 Key 选择 ────────────────────────────────────────
   * 用户有两个域名、分别属于两个 Resend 账号、加了两个 API Key 时，
   * 旧逻辑只取 ORDER BY id LIMIT 1 的第一个 Key。第二个账号的
   * email_id 拿第一个 Key 去查必然 404 → 正文拉不到 → 存成 0 B 空壳信。
   * 现在按「域名映射 → 已知来源 → 其余候选」排序，逐个试到成功为止。 */
  const keys = resendKeyCandidates(ctx);
  if (!keys.length) {
    warnings.push('未配置 Resend API Key，只保存元数据；到「收信通道」填写后可用「立即拉取」补回正文');
    base.warning = warnings.join(' · ');
    return [base];
  }
  const ordered = orderResendKeys(keys, ctx, base);
  let usedKey = '';
  const failures: string[] = [];
  for (const key of ordered) {
    try {
      const r = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, {
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!r.ok) {
        failures.push(`HTTP ${r.status}`);
        continue;
      }
      const e = (await r.json()) as Record<string, unknown>;
      usedKey = key;
      base.from = extractEmail(str(e.from)) || base.from;
      base.fromName = extractName(str(e.from)) || base.fromName;
      // 回拉结果为准，但也保留 webhook 的候选（两边可能互补）
      base.to = recipientCandidates(e.to, e.received_for, base.to);
      base.matchCandidates = recipientCandidates(
        e.to, e.received_for, e.cc, e.bcc, base.matchCandidates,
      );
      base.subject = str(e.subject) || base.subject;
      base.text = str(e.text);
      base.html = str(e.html);
      base.messageId = normMessageId(headerFrom(e.headers, 'Message-ID')) || base.messageId;
      const hdrFrom = headerFrom(e.headers, 'from') || headerFrom(e.headers, 'From');
      if (hdrFrom) {
        base.from = extractEmail(hdrFrom) || base.from;
        base.fromName = extractName(hdrFrom) || base.fromName;
      }
      // 只进匹配候选，不写进 to_addr 污染界面
      const hints = recipientHintsFromHeaders(e.headers);
      if (hints.length) base.matchCandidates = recipientCandidates(base.matchCandidates, hints);
      if (!base.text && !base.html) warnings.push('回拉成功但 Resend 未返回正文');
      break;
    } catch (e) {
      failures.push(String(e).slice(0, 50));
    }
  }
  if (!usedKey) warnings.push(`正文回拉失败（试过 ${ordered.length} 个 Key：${failures.join(' / ')}）`);

  // 附件：list → download_url（1 小时有效）。必须用拉到正文的那个账号的 Key。
  if (usedKey) try {
    const r = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}/attachments`, {
      headers: { Authorization: `Bearer ${usedKey}` },
      signal: AbortSignal.timeout(6000),
    });
    if (r.ok) {
      const j = (await r.json()) as { data?: { filename?: string; content_type?: string; download_url?: string }[] };
      const atts: InboundAttachment[] = [];
      for (const a of j.data ?? []) {
        if (!a.download_url) continue;
        try {
          const f = await fetch(a.download_url, { signal: AbortSignal.timeout(8000) });
          const buf = await f.arrayBuffer();
          if (buf.byteLength > MAX_ATTACHMENT) continue;
          atts.push({
            filename: a.filename || 'file',
            contentType: a.content_type || 'application/octet-stream',
            content: buf,
          });
        } catch {
          /* 单个附件失败跳过 */
        }
      }
      if (atts.length) base.attachments = atts;
    } else {
      warnings.push(`附件列表 HTTP ${r.status}`);
    }
  } catch {
    warnings.push('附件回拉失败（不影响正文）');
  }

  if (warnings.length) base.warning = warnings.join(' · ');
  return [base];
}

/* ── Postmark ──────────────────────────────────────────────── */
function parsePostmark(req: Request): Promise<InboundMail[]> {
  return readJson(req).then((b) => {
    if (!b.From && !b.Subject && !b.TextBody) return [];
    const atts: InboundAttachment[] = [];
    if (Array.isArray(b.Attachments)) {
      for (const a of b.Attachments as Record<string, unknown>[]) {
        const content = str(a.Content);
        if (!content) continue;
        try {
          const buf = b64ToBuffer(content);
          if (buf.byteLength > MAX_ATTACHMENT) continue;
          atts.push({
            filename: str(a.Name) || 'file',
            contentType: str(a.ContentType) || 'application/octet-stream',
            content: buf,
          });
        } catch {
          /* 坏 base64 跳过 */
        }
      }
    }
    return [
      {
        from: extractEmail(str(b.From)),
        fromName: str(b.FromName) || extractName(str(b.From)),
        to: toRecipients(b.To, b.ToFull, b.OriginalRecipient),
        subject: str(b.Subject) || '(无主题)',
        text: str(b.TextBody ?? b.StrippedTextReply),
        html: str(b.HtmlBody),
        messageId: str(b.MessageID) || undefined,
        eventId: str(b.MessageID) || undefined,
        attachments: atts,
        source: 'postmark',
      },
    ];
  });
}

/* ── SendGrid Inbound Parse ─────────────────────────────────── */
async function parseSendGrid(req: Request): Promise<InboundMail[]> {
  const { fields, files } = await readFields(req);
  if (!fields.from && !fields.to && !fields.subject && !files.size) return [];

  // 勾了「POST the raw, full MIME message」时优先用原始邮件，字段最全
  if (typeof fields.email === 'string' && fields.email.includes('\n')) {
    const m = await fromRawMime(fields.email, 'sendgrid');
    if (m.to.length) return [m];
  }

  let envelopeTo: string[] = [];
  try {
    const envObj = JSON.parse(str(fields.envelope)) as { to?: string[] };
    envelopeTo = toRecipients(envObj.to);
  } catch {
    /* 没开 envelope 就用 to 字段 */
  }

  const atts: InboundAttachment[] = [];
  for (const [k, f] of files) {
    if (!/^attachment\d*$/i.test(k)) continue;
    if (f.size > MAX_ATTACHMENT) continue;
    atts.push({
      filename: f.name || 'file',
      contentType: f.type || 'application/octet-stream',
      content: await f.arrayBuffer(),
    });
  }

  const headers = str(fields.headers);
  const messageId = /^Message-ID:\s*(.+)$/im.exec(headers)?.[1]?.trim();

  return [
    {
      from: extractEmail(str(fields.from)),
      fromName: extractName(str(fields.from)),
      to: envelopeTo.length ? envelopeTo : toRecipients(fields.to),
      subject: str(fields.subject) || '(无主题)',
      text: str(fields.text),
      html: str(fields.html),
      messageId,
      attachments: atts,
      source: 'sendgrid',
    },
  ];
}

/* ── Mailgun Routes ─────────────────────────────────────────── */
async function parseMailgun(req: Request): Promise<InboundMail[]> {
  const { fields, files } = await readFields(req);
  if (!fields.recipient && !fields.sender && !fields['body-plain'] && !fields['body-html']) return [];

  let headers: unknown = fields['message-headers'];
  if (typeof headers === 'string') {
    try {
      headers = JSON.parse(headers);
    } catch {
      headers = [];
    }
  }

  const atts: InboundAttachment[] = [];
  for (const [k, f] of files) {
    if (!/^attachment/i.test(k)) continue;
    if (f.size > MAX_ATTACHMENT) continue;
    atts.push({
      filename: f.name || 'file',
      contentType: f.type || 'application/octet-stream',
      content: await f.arrayBuffer(),
    });
  }
  // JSON 模式下附件在数组里、base64 编码
  if (!atts.length && Array.isArray(fields.attachments)) {
    for (const a of fields.attachments as Record<string, unknown>[]) {
      const content = str(a.content ?? a.Content);
      if (!content) continue;
      try {
        const buf = b64ToBuffer(content);
        if (buf.byteLength > MAX_ATTACHMENT) continue;
        atts.push({
          filename: str(a.filename ?? a.Name) || 'file',
          contentType: str(a['content-type'] ?? a.ContentType) || 'application/octet-stream',
          content: buf,
        });
      } catch {
        /* 跳过 */
      }
    }
  }

  const messageId = headerFrom(headers, 'Message-Id') || headerFrom(headers, 'Message-ID');
  return [
    {
      from: extractEmail(str(fields.sender ?? fields.from)) || headerFrom(headers, 'From'),
      fromName: extractName(str(fields.sender ?? fields.from)) || extractName(headerFrom(headers, 'From')),
      to: toRecipients(fields.recipient ?? fields.to, headerFrom(headers, 'To')),
      subject: str(fields.subject) || headerFrom(headers, 'Subject') || '(无主题)',
      text: str(fields['body-plain'] ?? fields.text),
      html: str(fields['body-html'] ?? fields.html),
      messageId: messageId || undefined,
      eventId: messageId || undefined,
      attachments: atts,
      source: 'mailgun',
    },
  ];
}

/* ── Brevo（原 Sendinblue）Inbound Parsing ───────────────────
 * 官方文档：https://developers.brevo.com/docs/inbound-parse-webhooks
 *
 * 和别家最不一样的两点：
 *  1) 顶层 items 是数组 —— 一次 POST 可能带多封邮件（批量）
 *  2) 附件不含内容，只有 DownloadToken，要另调
 *     GET /v3/inbound/attachments/:token 下载（api-key 头）
 *
 * Brevo 不签 webhook，安全靠 URL 里的 ?key= / Basic / Bearer。
 * 另外它自带 Spam.Score（rspamd），只作为参考展示，不覆盖 Workers AI 裁决。 */
function brevoMailbox(v: unknown): { address: string; name: string } {
  if (!v || typeof v !== 'object') return { address: '', name: '' };
  const o = v as Record<string, unknown>;
  return {
    address: extractEmail(str(o.Address ?? o.address ?? o.Email ?? o.email)),
    name: str(o.Name ?? o.name),
  };
}

/** Brevo 的 Headers 是 array<string | string[]>，从里面翻 Message-ID */
function brevoHeader(headers: unknown, name: string): string {
  if (!Array.isArray(headers)) return '';
  const target = `${name.toLowerCase()}:`;
  for (const h of headers) {
    const parts = Array.isArray(h) ? h : [h];
    for (const x of parts) {
      if (typeof x === 'string' && x.toLowerCase().startsWith(target)) {
        return x.slice(target.length).trim();
      }
    }
  }
  return '';
}

async function parseBrevo(req: Request, ctx: ParseContext): Promise<InboundMail[]> {
  const body = await readJson(req);
  // 批量是常态；也兼容被转发器解包成单封对象的情况
  const items: unknown[] = Array.isArray(body.items)
    ? body.items
    : body.From || body.Subject || body.RawTextBody
      ? [body]
      : [];
  if (!items.length) return [];

  const key = ctx.settings.inbound_brevo_api_key || ctx.brevoApiKey || '';
  const out: InboundMail[] = [];

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const e = raw as Record<string, unknown>;
    const from = brevoMailbox(e.From);
    const recipients = toRecipients(e.Recipients, e.To, e.Cc, e.ToFull);
    const uuids = Array.isArray(e.Uuid) ? e.Uuid.map((x) => str(x)).filter(Boolean) : [];
    const messageId = str(e.MessageId) || brevoHeader(e.Headers, 'Message-ID');

    const spamRaw = e.Spam && typeof e.Spam === 'object'
      ? (e.Spam as Record<string, unknown>).Score
      : undefined;
    const spamHint = typeof spamRaw === 'number' && Number.isFinite(spamRaw) ? spamRaw : undefined;

    // 附件：只有 DownloadToken，逐个回拉
    const atts: InboundAttachment[] = [];
    let warning = '';
    if (Array.isArray(e.Attachments) && e.Attachments.length) {
      if (!key) {
        warning = `有 ${e.Attachments.length} 个附件，但未配置 Brevo API Key，附件未下载`;
      } else {
        for (const a of e.Attachments as Record<string, unknown>[]) {
          const token = str(a.DownloadToken ?? a.downloadToken);
          if (!token) continue;
          try {
            const r = await fetch(
              `https://api.brevo.com/v3/inbound/attachments/${encodeURIComponent(token)}`,
              { headers: { 'api-key': key }, signal: AbortSignal.timeout(8000) },
            );
            if (!r.ok) continue;
            const buf = await r.arrayBuffer();
            if (buf.byteLength > MAX_ATTACHMENT) continue;
            atts.push({
              filename: str(a.Name ?? a.name) || 'file',
              contentType: str(a.ContentType ?? a.contentType) || 'application/octet-stream',
              content: buf,
            });
          } catch {
            /* 单个附件失败跳过，不影响正文 */
          }
        }
        if (atts.length < e.Attachments.length) {
          warning = `部分附件下载失败（${atts.length}/${e.Attachments.length}）`;
        }
      }
    }

    out.push({
      from: from.address || extractEmail(str(e.From)),
      fromName: from.name || extractName(str(e.From)),
      to: recipients,
      subject: str(e.Subject) || '(无主题)',
      // Brevo 会把签名剥掉生成 Markdown，没纯文本时用它兜底
      text: str(e.RawTextBody) || str(e.ExtractedMarkdownMessage),
      html: str(e.RawHtmlBody),
      messageId: messageId || undefined,
      eventId: uuids[0] || messageId || undefined,
      attachments: atts,
      spamHint,
      warning: warning || undefined,
      source: 'brevo',
    });
  }
  return out;
}

/* ── 自建接口 ────────────────────────────────────────────────
 * 最通用的一种：POST 一段 JSON 就能入库，给脚本 / n8n / 自己服务器用。
 * 也支持 raw 字段传原始 MIME。 */
async function parseGeneric(req: Request): Promise<InboundMail[]> {
  const b = await readJson(req);
  if (!b.from && !b.to && !b.subject && !b.raw) return [];
  if (typeof b.raw === 'string') {
    const m = await fromRawMime(b.raw, 'generic', {
      eventId: str(b.eventId ?? b.messageId) || undefined,
    });
    return [m];
  }

  const atts: InboundAttachment[] = [];
  if (Array.isArray(b.attachments)) {
    for (const a of b.attachments as Record<string, unknown>[]) {
      const content = str(a.content ?? a.Content);
      if (!content) continue;
      try {
        const buf = b64ToBuffer(content);
        if (buf.byteLength > MAX_ATTACHMENT) continue;
        atts.push({
          filename: str(a.filename ?? a.name ?? a.Name) || 'file',
          contentType: str(a.contentType ?? a.content_type ?? a.ContentType) || 'application/octet-stream',
          content: buf,
        });
      } catch {
        /* 跳过 */
      }
    }
  }

  return [
    {
      from: extractEmail(str(b.from)),
      fromName: str(b.fromName ?? b.from_name) || extractName(str(b.from)),
      to: toRecipients(b.to ?? b.recipient, b.to_addr),
      subject: str(b.subject) || '(无主题)',
      text: str(b.text ?? b.text_body),
      html: str(b.html ?? b.html_body),
      messageId: str(b.messageId ?? b.message_id) || undefined,
      eventId: str(b.eventId ?? b.messageId ?? b.message_id) || undefined,
      attachments: atts,
      size: Number(b.size) || undefined,
      source: 'generic',
    },
  ];
}

/** 主入口：按来源分发解析。永不抛异常，解析不出来返回空数组。 */
export async function parseInbound(
  source: InboundSource,
  req: Request,
  ctx: ParseContext,
): Promise<InboundMail[]> {
  try {
    switch (source) {
      case 'resend':
        return await parseResend(req, ctx);
      case 'postmark':
        return await parsePostmark(req);
      case 'sendgrid':
        return await parseSendGrid(req);
      case 'mailgun':
        return await parseMailgun(req);
      case 'brevo':
        return await parseBrevo(req, ctx);
      case 'generic':
        return await parseGeneric(req);
      default:
        return [];
    }
  } catch (e) {
    console.error('inbound parse failed', source, e);
    return [];
  }
}
