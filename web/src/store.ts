import { reactive, watch } from 'vue';
import { api, clearToken as clearTokenRaw, type Me, type PublicConfig, type SetupStatus } from './api';
import { applyTheme, themeFromSettings, uiStyleFromSettings } from './lib/theme';

interface State {
  me: Me | null;
  config: PublicConfig | null;
  setup: SetupStatus | null;
  toast: { text: string; kind: 'ok' | 'err' } | null;
}

export const store = reactive<State>({
  me: null,
  config: null,
  setup: null,
  toast: null,
});

let timer: number | undefined;

export function toast(text: string, kind: 'ok' | 'err' = 'ok'): void {
  store.toast = { text, kind };
  window.clearTimeout(timer);
  timer = window.setTimeout(() => (store.toast = null), 3200);
}

export async function loadConfig(): Promise<void> {
  try {
    store.config = await api.get<PublicConfig>('/system/config');
  } catch {
    store.config = {
      appName: 'Henna Mail',
      domains: [],
      allowRegister: true,
      strategy: 'priority',
      attachments: false,
      settings: { ui_style: 'tech' },
    };
  }
}

/** 快速上手状态：侧边栏红点、写信页引导条、引导页共用，避免各处重复请求 */
export async function loadSetup(): Promise<SetupStatus | null> {
  try {
    store.setup = await api.get<SetupStatus>('/setup/status');
  } catch {
    store.setup = null;
  }
  return store.setup;
}

/**
 * 配置变化即换肤。首次进入时也会触发一次，
 * 所以登录页在未登录状态下同样是站点设定的主题色。
 */
watch(
  () => store.config?.settings,
  (st) => applyTheme(themeFromSettings(st as Record<string, string> | undefined), uiStyleFromSettings(st as Record<string, string> | undefined)),
  { immediate: true, deep: true },
);

/** 清除本地登录态（token + 角色缓存） */
export function clearToken(): void {
  clearTokenRaw();
  try {
    localStorage.removeItem('henna.role');
  } catch {
    /* 忽略 */
  }
}

/** 登录成功后调用：写入 token 并缓存角色 */
export function markRole(role: string): void {
  try {
    localStorage.setItem('henna.role', role);
  } catch {
    /* 忽略 */
  }
}

export async function loadMe(): Promise<Me | null> {
  try {
    store.me = await api.get<Me>('/auth/me');
    // 缓存角色，路由守卫要用来判断能不能进管理页
    try {
      if (store.me?.role) localStorage.setItem('henna.role', store.me.role);
    } catch {
      /* 隐私模式下 localStorage 可能不可用 */
    }
    return store.me;
  } catch {
    store.me = null;
    return null;
  }
}

export function logout(): void {
  clearToken();
  store.me = null;
  store.setup = null;
  location.href = '/login';
}

export function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 完整日期（含年）。
 * fmtTime 在跨年后会把「去年 12/30」显示成 12/30，看不出是哪一年 ——
 * 用在「注册于」这种场景会误导，所以单独给一个带年份的版本。
 */
export function fmtDate(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
