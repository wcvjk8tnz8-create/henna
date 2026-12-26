/**
 * 入站邮件的统一中间格式。
 *
 * 收信原来只有一条路：Cloudflare Email Routing → ForwardableEmailMessage。
 * 现在多了「域名没托管到 Cloudflare」的场景，走发信商的 inbound webhook
 * 或自建接口。各家的 payload 千差万别，先归一化成这一个结构，
 * 后面的归属匹配 / AI 垃圾侦测 / 入库 / 规则分发完全复用同一套代码。
 */
export interface InboundAttachment {
  filename: string;
  contentType: string;
  content: ArrayBuffer;
}

export interface InboundMail {
  from: string;
  fromName?: string;
  /** 真实收件人，用于入库的 to_addr 与界面展示 */
  to: string[];
  /**
   * 额外的归属匹配候选（如 cc / bcc / Resend 的 received_for）。
   * 只参与「这封信属于谁」的判定，不写进 to_addr 污染界面。
   * 为空时归属匹配回落到 to。
   */
  matchCandidates?: string[];
  subject: string;
  text?: string;
  html?: string;
  /** RFC 5322 Message-ID，用于去重（webhook 会重试） */
  messageId?: string;
  /** 服务商侧的事件 / 邮件 id，用于去重与日志 */
  eventId?: string;
  attachments?: InboundAttachment[];
  /** 原始邮件体积（字节） */
  size?: number;
  /** 服务商自带的垃圾评分（如 Brevo 的 Spam.Score，rspamd 算的），仅作展示参考 */
  spamHint?: number;
  /** 解析过程中的降级提示，写进入站日志，不污染邮件正文 */
  warning?: string;
  /** 来源：cloudflare / resend / postmark / sendgrid / mailgun / brevo / generic */
  source: string;
}

export type InboundSource =
  | 'cloudflare'
  | 'resend'
  | 'postmark'
  | 'sendgrid'
  | 'mailgun'
  | 'brevo'
  | 'generic';

export const INBOUND_SOURCES: InboundSource[] = [
  'cloudflare',
  'resend',
  'postmark',
  'sendgrid',
  'mailgun',
  'brevo',
  'generic',
];

/** 从「Display Name <a@b.com>」里抠出纯地址 */
export function extractEmail(s: string | undefined | null): string {
  if (!s) return '';
  const m = /<([^>]+)>/.exec(s) ?? /([^\s<>,;]+@[^\s<>,;]+)/.exec(s);
  return (m?.[1] ?? m?.[0] ?? '').trim().toLowerCase();
}

/** 从「Display Name <a@b.com>」里抠出显示名 */
export function extractName(s: string | undefined | null): string {
  if (!s) return '';
  const m = /^([^<]*?)\s*</.exec(s);
  return (m?.[1] ?? '').trim().replace(/^["']|["']$/g, '');
}

/** 把 +tag 去掉，Postmark 的 MailboxHash / 子地址寻址都靠这个 */
export function stripPlusTag(addr: string): string {
  const [local, domain] = addr.split('@');
  if (!domain) return addr;
  return `${local.split('+')[0]}@${domain}`;
}

/** 多个收件人字段（可能是字符串、数组、逗号串）统一成去重数组 */
export function toRecipients(...values: unknown[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (Array.isArray(v)) {
      for (const item of v) out.push(...toRecipients(item));
    } else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      out.push(extractEmail(String(o.Email ?? o.email ?? o.Address ?? o.address ?? '')));
    } else if (typeof v === 'string') {
      for (const part of v.split(/[,;]/)) {
        const a = extractEmail(part);
        if (a) out.push(a);
      }
    }
  }
  return [...new Set(out.filter(Boolean))];
}
