<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, setToken, type Me } from '../api';
import { loadConfig, loadMe, markRole, store, toast } from '../store';
import CloudSky from '../components/CloudSky.vue';
import CloudShader from '../components/CloudShader.vue';
import EmailField from '../components/EmailField.vue';

const router = useRouter();
const route = useRoute();
const mode = ref<'login' | 'register'>('login');
const email = ref('');
const password = ref('');
const code = ref('');
const loading = ref(false);
const turnstileToken = ref('');
const showNotice = ref(false);

const st = computed(() => store.config?.settings ?? {});
const bgMode = computed(() => st.value.login_bg_mode || 'builtin');
const opacity = computed(() => Number(st.value.login_opacity || 0.92));

/** 自定义图片 / 每日一图 的最终 URL */
const bgUrl = computed(() => {
  if (bgMode.value === 'custom') return st.value.login_bg || '';
  if (bgMode.value === 'api') return st.value.login_bg_api || '';
  return '';
});

const shaderSpeed = computed(() => Number(st.value.login_shader_speed || 1) || 1);
const shaderCount = computed(() => Math.min(6, Math.max(1, Number(st.value.login_shader_count || 6) || 6)));

const useImage = computed(() => bgMode.value !== 'builtin' && !!bgUrl.value);
const useSky = computed(() => !useImage.value);

/** 图片加载失败时自动回退到内置晴空，避免白屏 */
const imgFailed = ref(false);
watch(bgUrl, () => { imgFailed.value = false; });
const showSky = computed(() => useSky.value || imgFailed.value);

const emailPlaceholder = computed(() =>
  st.value.hide_login_domain === 'true' ? '请输入邮箱' : 'you@example.com',
);

/** 可选域名：站点配置的托管域名 */
const domains = computed(() => store.config?.domains ?? []);
const hideDomain = computed(() => st.value.hide_login_domain === 'true');

const oauthList = computed(
  () =>
    [
      { key: 'github', label: 'GitHub', on: st.value.oauth_github_enabled === 'true' },
      { key: 'google', label: 'Google', on: st.value.oauth_google_enabled === 'true' },
      { key: 'linuxdo', label: 'LinuxDo', on: st.value.oauth_linuxdo_enabled === 'true' },
    ].filter((x) => x.on),
);

const needTurnstile = computed(() => {
  if (st.value.turnstile_enabled !== 'true') return false;
  if (!st.value.turnstile_site_key) return false;
  return mode.value === 'login' ? st.value.turnstile_login === 'true' : st.value.turnstile_register === 'true';
});

/* ── Turnstile ─────────────────────────────────────── */
const tsEl = ref<HTMLDivElement | null>(null);
let tsWidgetId: string | null = null;

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement | string, opts: Record<string, unknown>) => string;
      reset: (id: string) => void;
    };
  }
}

function mountTurnstile() {
  if (!needTurnstile.value || !tsEl.value) return;
  const render = () => {
    if (!window.turnstile || !tsEl.value) return;
    tsWidgetId = window.turnstile.render(tsEl.value, {
      sitekey: st.value.turnstile_site_key,
      theme: 'light',
      callback: (t: string) => { turnstileToken.value = t; },
      'error-callback': () => { turnstileToken.value = ''; },
      'expired-callback': () => { turnstileToken.value = ''; },
    });
  };
  if (window.turnstile) return render();
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
  script.async = true;
  script.onload = render;
  document.head.appendChild(script);
}

onMounted(async () => {
  await loadConfig();
  if (st.value.site_notice_enabled === 'true' && st.value.site_notice_content) showNotice.value = true;
  mountTurnstile();
});

/** 是否自己输入了完整地址（此时不再拼接后缀） */
const isFullAddress = computed(() => email.value.includes('@'));

async function submit() {
  if (!email.value || !password.value) return toast('请填写邮箱与密码', 'err');
  if (!email.value.includes('@')) return toast('邮箱格式不正确', 'err');
  if (needTurnstile.value && !turnstileToken.value) return toast('请先完成人机验证', 'err');
  loading.value = true;
  try {
    const path = mode.value === 'login' ? '/auth/login' : '/auth/register';
    const body =
      mode.value === 'login'
        ? { email: email.value, password: password.value, turnstileToken: turnstileToken.value }
        : { email: email.value, password: password.value, code: code.value, turnstileToken: turnstileToken.value };
    const data = await api.post<{ token: string; user: Me }>(path, body);
    setToken(data.token);
    markRole(data.user.role);
    await loadMe();
    toast(mode.value === 'login' ? '欢迎回来' : '注册成功');
    router.push((route.query.r as string) || '/');
  } catch (e) {
    toast((e as Error).message, 'err');
    if (window.turnstile && tsWidgetId) window.turnstile.reset(tsWidgetId);
  } finally {
    loading.value = false;
  }
}

function switchMode(m: 'login' | 'register') {
  mode.value = m;
  turnstileToken.value = '';
  if (window.turnstile && tsWidgetId) window.turnstile.reset(tsWidgetId);
}

function oauthLogin(key: string) {
  window.location.href = `/api/oauth/${key}/authorize`;
}
</script>

<template>
  <!-- login-shell：登录页固定浅色语义，Cloud Shader 天空与配色完全不动 -->
  <div class="login-shell relative flex min-h-full bg-[var(--ui-panel)]">
    <!-- 左：背景（内置晴空 / 自定义图片 / 每日一图） -->
    <div class="pointer-events-none fixed inset-0">
      <CloudShader
        v-if="showSky"
        class="h-full w-full"
        :speed="shaderSpeed"
        :count="shaderCount"
        :cloud-color="st.login_shader_cloud || '#fbf8f2'"
        :sky-top-color="st.login_shader_sky_top || '#3876ba'"
        :sky-bottom-color="st.login_shader_sky_bottom || '#8cbfe8'"
      >
        <!-- WebGL 不可用时回退到 CSS 版晴空 -->
        <CloudSky />
      </CloudShader>
      <img v-else :src="bgUrl" alt="" class="h-full w-full object-cover" @error="imgFailed = true" />
      <!-- 移动端整屏压白保证可读；桌面端只把右侧面板区域压成纯白 -->
      <div class="absolute inset-0 md:hidden" :style="{ backgroundColor: `rgba(255,255,255,${Math.max(opacity, 0.85)})` }" />
      <div
        class="absolute inset-y-0 right-0 hidden w-[46%] md:block"
        :style="{ backgroundColor: `rgba(255,255,255,${opacity})` }"
      />
    </div>

    <!-- 右：登录面板 -->
    <div
      class="relative flex min-h-full w-full items-center justify-center px-5 py-10 md:ml-auto md:w-[46%] md:justify-center md:px-10"
    >
      <div class="w-full max-w-sm">
        <!-- Logo -->
        <div class="mb-7 flex items-center gap-3 md:mb-9">
          <img src="/logo-512.png" alt="Henna Mail" class="h-10 w-auto md:h-12" />
        </div>

        <div class="mb-2 flex items-center gap-2">
          <span class="status-dot"></span>
          <span class="eyebrow">secure access · edge mail</span>
        </div>
        <h1 class="text-xl font-semibold tracking-tight text-ink-900 md:text-2xl">
          {{ mode === 'login' ? '欢迎回来' : '创建账号' }}
        </h1>
        <p class="mt-1.5 text-sm text-ink-500">输入账号信息以开始使用邮箱系统</p>

        <div class="mt-6 flex gap-1 rounded-lg bg-sand-100 p-1">
          <button
            class="flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition"
            :class="mode === 'login' ? 'bg-[var(--ui-panel)] text-ink-900 shadow-sm' : 'text-ink-500'"
            @click="switchMode('login')"
          >
            登录
          </button>
          <button
            v-if="store.config?.allowRegister !== false"
            class="flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition"
            :class="mode === 'register' ? 'bg-[var(--ui-panel)] text-ink-900 shadow-sm' : 'text-ink-500'"
            @click="switchMode('register')"
          >
            注册
          </button>
        </div>

        <form class="mt-5 space-y-4" novalidate @submit.prevent="submit">
          <div>
            <label class="label">邮箱</label>
            <EmailField
              v-model="email"
              :domains="domains"
              :hide-domain="hideDomain"
              :placeholder="emailPlaceholder"
            />
            <p v-if="isFullAddress" class="mt-1 text-[11px] text-ink-500">
              已输入完整地址，将按你填写的邮箱提交
            </p>
          </div>
          <div>
            <label class="label">密码</label>
            <input
              v-model="password"
              class="input"
              type="password"
              placeholder="至少 6 位"
              autocomplete="current-password"
            />
          </div>
          <div v-if="mode === 'register'">
            <label class="label">邀请码（若站点要求）</label>
            <input v-model="code" class="input" placeholder="可留空" />
          </div>

          <div v-show="needTurnstile" ref="tsEl" class="flex justify-center"></div>

          <button class="btn-primary w-full !py-2.5" :disabled="loading">
            {{ loading ? '处理中…' : mode === 'login' ? '登录' : '注册' }}
          </button>
        </form>

        <p class="mt-4 text-center text-sm text-ink-500">
          {{ mode === 'login' ? '还没有账号？' : '已有账号？' }}
          <button
            class="font-medium text-henna-600 hover:underline"
            @click="switchMode(mode === 'login' ? 'register' : 'login')"
          >
            {{ mode === 'login' ? '创建账号' : '去登录' }}
          </button>
        </p>

        <div v-if="oauthList.length" class="mt-5">
          <div class="mb-2.5 flex items-center gap-2">
            <span class="h-px flex-1 bg-sand-200" />
            <span class="text-[11px] text-ink-500">或使用第三方登录</span>
            <span class="h-px flex-1 bg-sand-200" />
          </div>
          <div class="flex flex-wrap gap-2">
            <button v-for="o in oauthList" :key="o.key" class="btn-ghost flex-1" @click="oauthLogin(o.key)">
              {{ o.label }}
            </button>
          </div>
        </div>

        <p v-if="mode === 'register'" class="mt-5 text-center text-xs text-ink-500">
          首个注册的账号将自动成为管理员
        </p>

        <p class="mt-6 text-center">
          <a
            href="/landing.html"
            class="inline-flex items-center gap-1 text-[11px] text-ink-500 transition hover:text-henna-600"
          >
            <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M19 12H5M11 18l-6-6 6-6" stroke-linecap="round" />
            </svg>
            返回首页
          </a>
        </p>

        <p class="mt-4 text-center text-[11px] text-ink-500">
          Workers · D1 · KV · R2 · 多服务商发信
        </p>
      </div>
    </div>

    <!-- 网站公告 -->
    <div
      v-if="showNotice"
      class="fixed inset-0 z-50 grid place-items-center bg-ink-900/40 p-4"
      @click.self="showNotice = false"
    >
      <div class="card max-w-md p-5">
        <h2 class="mb-2 text-sm font-semibold text-ink-900">站点公告</h2>
        <p class="whitespace-pre-wrap text-sm leading-relaxed text-ink-700">{{ st.site_notice_content }}</p>
        <button class="btn-primary mt-4 w-full" @click="showNotice = false">知道了</button>
      </div>
    </div>
  </div>
</template>
