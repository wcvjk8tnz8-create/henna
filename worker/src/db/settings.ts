/**
 * 站点设置：D1 里的一张 key-value 表，带默认值与敏感字段掩码。
 *
 * 约定：
 * - 敏感字段（各种 secret）读取时只返回掩码 `****abcd`；
 * - 写入时若值以 `****` 开头，视为「未修改」，直接跳过 —— 前端回显掩码
 *   再提交不会把掩码写进数据库。
 */
import type { D1Database } from '@cloudflare/workers-types/experimental';
import { qAll, exec } from './query';

/** 敏感字段：永不以明文返回给前端 */
export const SECRET_KEYS = [
  'turnstile_secret_key',
  'oauth_github_secret',
  'oauth_google_secret',
  'oauth_linuxdo_secret',
  'telegram_bot_token',
  's3_secret_key',
  'ai_api_token',
  'inbound_resend_api_key',
  'inbound_brevo_api_key',
  'code_model',
  'delivery_webhook_secret',
  'inbound_resend_domain_keys',
] as const;

/** 公开字段：未登录也能读（登录页要用） */
export const PUBLIC_KEYS = [
  'site_title',
  'site_notice_enabled',
  'site_notice_content',
  'login_bg',
  'login_bg_mode',
  'login_bg_api',
  'login_opacity',
  'theme_primary',
  'theme_accent',
  'theme_surface',
  'theme_radius',
  'login_shader_sky_top',
  'login_shader_sky_bottom',
  'login_shader_cloud',
  'login_shader_count',
  'login_shader_speed',
  'hide_login_domain',
  'allow_register',
  'turnstile_enabled',
  'turnstile_login',
  'turnstile_register',
  'turnstile_site_key',
  'oauth_github_enabled',
  'oauth_google_enabled',
  'oauth_linuxdo_enabled',
] as const;

export const DEFAULT_SETTINGS: Record<string, string> = {
  // ── 基本
  site_title: 'Henna Mail',
  site_notice_enabled: 'false',
  site_notice_content: '',
  allow_register: 'true',
  require_invite: 'false',
  multi_address: 'true',
  multi_address_limit: '5',
  hide_login_domain: 'false',
  // ── 个性化
  // builtin = 内置晴空渐变 / custom = 自定义图片 / api = 每日一图接口
  login_bg_mode: 'builtin',
  login_bg: '',
  login_bg_api: '',
  login_opacity: '0.92',
  // ── 站点主题（运行时换肤）
  // 默认「深空青」科技外观；浅色暖赭等仍可从预设切回
  theme_primary: '#14b8a6',
  theme_accent: '#5eead4',
  theme_surface: '#0b1114',
  theme_radius: '6',
  // ── 内置云层（WebGL shader）配色与动态
  login_shader_sky_top: '#3876ba',
  login_shader_sky_bottom: '#8cbfe8',
  login_shader_cloud: '#fbf8f2',
  login_shader_count: '6',
  login_shader_speed: '1',
  // ── 人机验证
  turnstile_enabled: 'false',
  turnstile_login: 'true',
  turnstile_register: 'true',
  turnstile_site_key: '',
  turnstile_secret_key: '',
  // ── 第三方登录
  oauth_github_enabled: 'false',
  oauth_github_client_id: '',
  oauth_github_secret: '',
  oauth_google_enabled: 'false',
  oauth_google_client_id: '',
  oauth_google_secret: '',
  oauth_linuxdo_enabled: 'false',
  oauth_linuxdo_client_id: '',
  oauth_linuxdo_secret: '',
  // ── 消息推送（全局默认，用户级规则优先）
  push_telegram_enabled: 'false',
  telegram_bot_token: '',
  telegram_chat_id: '',
  push_webhook_enabled: 'false',
  webhook_url: '',
  push_forward_enabled: 'false',
  forward_email: '',
  forward_mode: 'rule', // all = 全部转发 / rule = 仅按规则
  // ── 对象存储
  storage_type: 'r2', // r2 | s3 | none
  storage_public_domain: '',
  s3_endpoint: '',
  s3_region: 'auto',
  s3_bucket: '',
  s3_access_key: '',
  s3_secret_key: '',
  // ── Workers AI
  ai_enabled: 'false',
  ai_model: '@cf/llava-hf/llava-1.5-7b-hf',
  ai_account_id: '',
  ai_api_token: '',
  // ── 垃圾邮件侦测（Workers AI）
  spam_enabled: 'true',
  spam_model: '@cf/meta/llama-3.1-8b-instruct',
  spam_threshold: '0.7',
  // mark = 仅标记 / quarantine = 标记且跳过转发推送 / reject = 直接丢弃
  spam_action: 'mark',
  spam_skip_push: 'true',
  spam_hide_inbox: 'true',
  spam_max_chars: '1200',
  // ── 验证码识别（对标 Cloud Mail 的招牌功能）
  // 正则先行（零成本、零延迟），没命中才考虑 Workers AI 兜底
  code_enabled: 'true',
  code_ai_fallback: 'true',
  code_model: '@cf/meta/llama-3.1-8b-instruct',
  // ── 发信状态回执（Resend 发送状态 webhook）
  delivery_webhook_enabled: 'true',
  // 空 = 复用 inbound_secret / JWT_SECRET
  delivery_webhook_secret: '',
  // ── 收信通道（域名未托管到 Cloudflare 时）
  // 空 = 用 JWT_SECRET 当 webhook 密钥（开箱即用，不用额外配置）
  inbound_secret: '',
  // 可填多个（逗号分隔）：两个域名分属两个 Resend 账号时，回拉会逐个试
  inbound_resend_api_key: '',
  // 可选精确映射：`domain=key, domain2=key2`，命中域名时优先用对应账号
  inbound_resend_domain_keys: '',
  // 空 = 自动从已配置的 Brevo 发信服务商取 API Key（下载附件用）
  inbound_brevo_api_key: '',
  // Brevo Inbound Parsing 的接收子域（如 reply.yourdomain.com）
  inbound_brevo_domain: '',
  // 快速上手：管理员确认「已在发信商后台验证发件域名」
  setup_domain_verified: 'false',
  // 定时从 Resend 拉取已接收邮件（webhook 挂掉时的兜底）
  inbound_poll_enabled: 'false',
};

export type SettingsMap = Record<string, string>;

interface SettingRow {
  key: string;
  value: string;
}

/** 读取全部设置（含默认值兜底） */
export async function getAllSettings(db: D1Database): Promise<SettingsMap> {
  const out: SettingsMap = { ...DEFAULT_SETTINGS };
  try {
    const rows = await qAll<SettingRow>(db, 'SELECT key, value FROM setting');
    for (const r of rows) out[r.key] = r.value;
  } catch {
    /* 表还没建好时用默认值 */
  }
  return out;
}

/** 读取单个设置 */
export async function getSetting(db: D1Database, key: string): Promise<string> {
  const row = await qOne<SettingRow>(db, 'SELECT value FROM setting WHERE key = ?', key).catch(
    () => null,
  );
  return row?.value ?? DEFAULT_SETTINGS[key] ?? '';
}

async function qOne<T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...args).first()) as T | null;
}

/** 批量写入。返回实际写入的键数量 */
export async function setSettings(db: D1Database, patch: SettingsMap): Promise<number> {
  let n = 0;
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    // 掩码回显 → 视为未修改
    if (SECRET_KEYS.includes(k as (typeof SECRET_KEYS)[number]) && String(v).startsWith('****')) {
      continue;
    }
    await exec(
      db,
      'INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      k,
      String(v),
    );
    n++;
  }
  return n;
}

/** 敏感字段掩码：保留末 4 位，便于确认改的是哪一个 */
export function maskSecret(v: string): string {
  if (!v) return '';
  const tail = v.slice(-4);
  return `****${tail}`;
}

/** 公开视图：只保留 PUBLIC_KEYS，且其中 secret 已掩码 */
export function toPublic(all: SettingsMap): SettingsMap {
  const out: SettingsMap = {};
  for (const k of PUBLIC_KEYS) {
    const v = all[k] ?? '';
    out[k] = SECRET_KEYS.includes(k as (typeof SECRET_KEYS)[number]) ? maskSecret(v) : v;
  }
  return out;
}

/** 管理员视图：全量，但 secret 掩码 */
export function toAdmin(all: SettingsMap): SettingsMap {
  const out: SettingsMap = {};
  for (const [k, v] of Object.entries(all)) {
    out[k] = SECRET_KEYS.includes(k as (typeof SECRET_KEYS)[number]) ? maskSecret(v) : v;
  }
  return out;
}

/** 取原始明文（仅后端内部使用，如调 Turnstile / OAuth） */
export async function getSecret(db: D1Database, key: string): Promise<string> {
  return getSetting(db, key);
}

export function isTrue(v: string | undefined): boolean {
  return v === 'true' || v === '1';
}
