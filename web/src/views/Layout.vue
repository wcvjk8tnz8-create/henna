<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import { clearToken, loadConfig, loadMe, loadSetup, logout, store, toast } from '../store';
import { applyTheme, themeFromSettings, uiStyleFromSettings, type UiStyle } from '../lib/theme';
import { api } from '../api';
import TechHud from '../components/TechHud.vue';

const route = useRoute();
const router = useRouter();

/** 侧边栏折叠状态，记在本地，换设备互不影响 */
const COLLAPSE_KEY = 'henna.sidebar.collapsed';
const collapsed = ref(localStorage.getItem(COLLAPSE_KEY) === '1');
function toggleSidebar() {
  collapsed.value = !collapsed.value;
  localStorage.setItem(COLLAPSE_KEY, collapsed.value ? '1' : '0');
}

const isAdmin = computed(() => store.me?.role === 'admin');

/**
 * 导航项按角色区分。
 * 普通用户只给「收件箱 / 写信 / 账户设置」三样 —— 邮箱地址、服务商、
 * 规则、日志这些都是站点级的运维入口，不该暴露给普通用户。
 * 后端对管理接口另有 adminOnly 中间件，这里只是收窄入口。
 */
/**
 * 引导入口只在管理员 + 关键步骤没完成时出现。
 * 普通用户按约定只看三项导航，但 /setup 路由仍可访问 —— 写信页的
 * 「现在还发不出信」横幅会把他们带过去。
 */
const showSetupNav = computed(() => {
  const s = store.setup;
  return !!s && (!s.canSend || !s.hasAddress);
});

const navs = computed(() => [
  { to: '/', label: '收件箱', icon: 'inbox' },
  { to: '/compose', label: '写信', icon: 'send' },
  /*
   * 管理项合并后只剩三个入口：
   *   全部收件箱 / 邮箱（地址+日志+分析）/ 站点管理（服务商+规则+用户+系统）
   * 邀请码独立成页，因为它日常用得多，塞在管理里每次都要多翻一层。
   */
  ...(isAdmin.value
    ? [
        // 只在「还发不出信」时出现，配好就自动收起，不占日常导航
        ...(showSetupNav.value ? [{ to: '/setup', label: '开始使用', icon: 'spark' }] : []),
        { to: '/all', label: '全部收件箱', icon: 'users' },
        { to: '/mail', label: '邮箱', icon: 'at' },
        { to: '/invites', label: '邀请码', icon: 'ticket' },
        { to: '/manage', label: '站点管理', icon: 'sliders' },
      ]
    : []),
  { to: '/settings', label: '账户设置', icon: 'gear' },
]);

/* ── 界面风格快捷切换 ───────────────────────────────────
 * 科技外观（深色 + 网格 + HUD）是默认，但有些账号的 setting 表里
 * 存着早期改过的浅色主题，看起来就是普通浅蓝后台。
 * 这里给一个随时能按的开关：管理员改全站，普通用户只改自己这台设备。
 */
const LOCAL_STYLE_KEY = 'henna.ui.style';
const uiStyle = computed<UiStyle>(() => {
  const local = localStorage.getItem(LOCAL_STYLE_KEY);
  if (local === 'tech' || local === 'light') return local;
  return uiStyleFromSettings(store.config?.settings);
});
const busyStyle = ref(false);

async function toggleUiStyle() {
  const next: UiStyle = uiStyle.value === 'tech' ? 'light' : 'tech';
  busyStyle.value = true;
  try {
    if (isAdmin.value) {
      await api.put('/system/settings', { ui_style: next });
      localStorage.removeItem(LOCAL_STYLE_KEY);
      await loadConfig();
    } else {
      localStorage.setItem(LOCAL_STYLE_KEY, next);
      applyTheme(themeFromSettings(store.config?.settings), next);
    }
    toast(next === 'tech' ? '已切到科技外观' : '已切到清爽浅色', 'ok');
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    busyStyle.value = false;
  }
}

onMounted(async () => {
  await loadConfig();
  const me = await loadMe();
  if (me) await loadSetup();
  // 兜底：token 失效时 /auth/me 会 401，这里把用户踢回登录页，
  // 避免顶着空侧边栏停在半死不活的状态
  if (!me) {
    clearToken();
    location.replace('/login');
  }
  // 普通用户的本地风格覆盖要在 loadConfig 触发的全局换肤之后再应用一次
  const local = localStorage.getItem(LOCAL_STYLE_KEY);
  if (local === 'tech' || local === 'light') {
    applyTheme(themeFromSettings(store.config?.settings), local);
  }
});

/** 写信页自己有「发送」，右下角按钮只在别的页面出现 */
const showComposeFab = computed(() => route.path !== '/compose');

const paths: Record<string, string> = {
  inbox: 'M4 13h4l2 3h4l2-3h4M4 13l4-7h8l4 7v6H4v-6z',
  send: 'M3 11l18-7-7 18-2.5-7.5L3 11z',
  at: 'M12 15a3 3 0 100-6 3 3 0 000 6zm9-3v6a9 9 0 11-3.5-7.1',
  plug: 'M9 3v4M15 3v4M7 7h10v3a5 5 0 01-10 0V7zM12 15v6',
  route: 'M6 19a2 2 0 100-4 2 2 0 000 4zm12-10a2 2 0 100-4 2 2 0 000 4zM8 17h8a4 4 0 000-8h-2',
  list: 'M4 6h16M4 12h16M4 18h10',
  shield: 'M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6l7-3z',
  spark: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3zM18.5 16l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z',
  gear: 'M12 15a3 3 0 100-6 3 3 0 000 6zm8-3a8 8 0 00-.2-1.7l1.7-1.3-1.7-3-2 .8a8 8 0 00-2.9-1.7L14.5 3h-3.4l-.4 2.1a8 8 0 00-2.9 1.7l-2-.8-1.7 3 1.7 1.3A8 8 0 004 12c0 .6.1 1.2.2 1.7l-1.7 1.3 1.7 3 2-.8a8 8 0 002.9 1.7l.4 2.1h3.4l.4-2.1a8 8 0 002.9-1.7l2 .8 1.7-3-1.7-1.3c.1-.5.2-1.1.2-1.7z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  sliders: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M16 4v4M10 10v4M20 16v4',
  users: 'M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75',
  ticket: 'M3 9V7a2 2 0 012-2h14a2 2 0 012 2v2a2 2 0 000 4v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4a2 2 0 000-4zM13 5v14',
  collapse: 'M15 6l-6 6 6 6',
  expand: 'M9 6l6 6-6 6',
};
</script>

<template>
  <div class="flex h-full">
    <!-- 侧边栏（桌面，可折叠） -->
    <aside
      class="hidden shrink-0 flex-col border-r border-sand-200 transition-[width] duration-200 md:flex"
      style="background: var(--ui-panel)"
      :class="collapsed ? 'w-[68px]' : 'w-60'"
    >
      <!-- 头部：logo + 折叠按钮 -->
      <div class="flex items-center gap-2.5 px-4 py-5" :class="collapsed ? 'justify-center px-2' : ''">
        <img src="/logo-512.png" alt="Henna Mail" class="h-7 w-auto shrink-0" />
        <div v-if="!collapsed" class="min-w-0 flex-1 leading-tight">
          <div class="truncate text-sm font-semibold text-ink-900">{{ store.config?.appName ?? 'Henna Mail' }}</div>
          <div class="eyebrow mt-0.5">edge mail console</div>
        </div>
      </div>
      <div v-if="!collapsed" class="mx-4 mb-3 flex items-center gap-2 border-t border-sand-200 pt-3">
        <span class="status-dot"></span>
        <span class="eyebrow">system online</span>
        <span class="mono-num ml-auto text-[10px] text-ink-500">{{ clock }}</span>
      </div>

      <div v-if="!collapsed" class="eyebrow px-6 pb-1">/ navigation</div>
      <nav class="flex-1 space-y-1 px-3">
        <RouterLink
          v-for="n in navs"
          :key="n.to"
          :to="n.to"
          class="nav-item"
          :class="{ 'nav-item-active': route.path === n.to, 'justify-center !px-0': collapsed }"
         :title="collapsed ? n.label : undefined"
        >
          <svg viewBox="0 0 24 24" class="h-4 w-4 shrink-0" fill="none" stroke="currentColor" stroke-width="1.8">
            <path :d="paths[n.icon]" stroke-linecap="round" />
          </svg>
          <span v-if="!collapsed">{{ n.label }}</span>
          <span v-if="n.to === '/setup'" class="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-henna-500/100"></span>
        </RouterLink>
      </nav>

      <!-- 折叠开关 -->
      <div class="border-t border-sand-200 p-2">
        <button
          class="nav-item w-full"
          :class="collapsed ? 'justify-center !px-0' : ''"
          :title="collapsed ? '展开侧边栏' : '收起侧边栏'"
          @click="toggleSidebar"
        >
          <svg viewBox="0 0 24 24" class="h-4 w-4 shrink-0" fill="none" stroke="currentColor" stroke-width="1.8">
            <path :d="collapsed ? paths.expand : paths.collapse" stroke-linecap="round" />
          </svg>
          <span v-if="!collapsed">收起侧边栏</span>
        </button>
        <button
          class="nav-item mt-1 w-full"
          :class="collapsed ? 'justify-center !px-0' : ''"
          :title="uiStyle === 'tech' ? '切到清爽浅色' : '切到科技外观'"
          :disabled="busyStyle"
          @click="toggleUiStyle"
        >
          <svg viewBox="0 0 24 24" class="h-4 w-4 shrink-0" fill="none" stroke="currentColor" stroke-width="1.8">
            <path v-if="uiStyle === 'tech'" d="M12 3v2m0 14v2M4.2 4.2l1.4 1.4m12.8 12.8l1.4 1.4M3 12h2m14 0h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4M12 8a4 4 0 100 8 4 4 0 000-8z" stroke-linecap="round" />
            <path v-else d="M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z" stroke-linecap="round" />
          </svg>
          <span v-if="!collapsed">{{ uiStyle === 'tech' ? '清爽浅色' : '科技外观' }}</span>
        </button>
      </div>

      <div class="border-t border-sand-200 p-3">
        <div v-if="store.me" class="mb-2 px-1">
          <div v-if="!collapsed" class="mono-num truncate text-xs font-medium text-ink-900">{{ store.me.email }}</div>
          <div v-else class="mx-auto mb-1 grid h-8 w-8 place-items-center rounded-full bg-henna-500/10 text-[11px] font-semibold text-henna-600">
            {{ (store.me.email[0] ?? '?').toUpperCase() }}
          </div>
          <div v-if="!collapsed" class="mono-num mt-0.5 text-[10px] uppercase tracking-wider text-ink-500">
            quota {{ store.me.used }}/{{ store.me.quota }} · {{ store.me.role }}
          </div>
        </div>
        <button class="btn-ghost w-full" :class="collapsed ? '!px-0' : ''" :title="collapsed ? '退出登录' : undefined" @click="logout">
          <svg v-if="collapsed" viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M15 17l5-5-5-5M20 12H9M12 3H5v18h7" stroke-linecap="round" />
          </svg>
          <span v-else>退出登录</span>
        </button>
      </div>
    </aside>

    <!-- 主区 -->
    <div class="flex min-w-0 flex-1 flex-col">
      <!-- 顶部 HUD 状态条：科技外观专属 -->
      <TechHud />

      <!-- 移动端顶栏 -->
      <header class="flex items-center justify-between border-b border-sand-200 px-4 py-3 md:hidden" style="background: var(--ui-panel)">
        <div class="flex items-center gap-2">
          <div class="grid h-8 w-8 place-items-center rounded-lg bg-henna-500/100" style="color: var(--brand-on, #fff)">
            <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M3 7h18v10H3z" />
              <path d="M3 7l9 6 9-6" />
            </svg>
          </div>
          <span class="text-sm font-semibold">{{ store.config?.appName ?? 'Henna Mail' }}</span>
        </div>
        <button class="btn-ghost !px-2 !py-1 text-xs" @click="logout">退出</button>
      </header>

      <!-- 移动端横向导航 -->
      <nav class="flex gap-1 overflow-x-auto border-b border-sand-200 px-2 py-2 md:hidden" style="background: var(--ui-panel)">
        <RouterLink
          v-for="n in navs"
          :key="n.to"
          :to="n.to"
          class="shrink-0 rounded-full px-3 py-1.5 text-xs font-medium text-ink-500"
          :class="route.path === n.to ? 'bg-henna-500/10 text-henna-600' : 'hover:bg-sand-100'"
        >
          {{ n.label }}
        </RouterLink>
      </nav>

      <main class="min-h-0 flex-1 overflow-y-auto">
        <RouterView />
      </main>
    </div>

    <!-- 右下角写信按钮（Gmail 风格） -->
    <button
      v-if="showComposeFab"
      class="fixed bottom-6 right-6 z-40 flex items-center gap-2 rounded-full bg-henna-500/100 px-4 py-3 text-sm font-medium shadow-lg transition hover:bg-henna-600 active:bg-henna-700 md:bottom-8 md:right-8"
      style="color: var(--brand-on, #fff)"
      title="写信"
      @click="router.push('/compose')"
    >
      <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M12 5v14M5 12h14" stroke-linecap="round" />
      </svg>
      <span class="hidden sm:inline">写信</span>
    </button>
  </div>
</template>
