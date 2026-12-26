<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { api, type AiStatus, type AiTestResult, type SettingsMap, type StorageStatus } from '../api';
import { store, toast } from '../store';
import Toggle from '../components/Toggle.vue';
import Section from '../components/Section.vue';
import {
  THEME_PRESETS,
  applyTheme,
  buildScale,
  buildAccent,
  buildSurface,
  themeFromSettings,
  uiStyleFromSettings,
  type ThemeSpec,
  type UiStyle,
} from '../lib/theme';

const s = ref<SettingsMap>({});
const loading = ref(true);
const saving = ref(false);
const storage = ref<StorageStatus | null>(null);
const bgUploading = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

/* ── 布尔字段的读写助手 ─────────────────────────────── */
const flag = (k: string) => computed({
  get: () => s.value[k] === 'true',
  set: (v: boolean) => { s.value[k] = v ? 'true' : 'false'; },
});

const allowRegister = flag('allow_register');
const requireInvite = flag('require_invite');
const hideLoginDomain = flag('hide_login_domain');
const multiAddress = flag('multi_address');
const noticeEnabled = flag('site_notice_enabled');
const turnstileEnabled = flag('turnstile_enabled');
const turnstileLogin = flag('turnstile_login');
const turnstileRegister = flag('turnstile_register');
const github = flag('oauth_github_enabled');
const google = flag('oauth_google_enabled');
const linuxdo = flag('oauth_linuxdo_enabled');
const tg = flag('push_telegram_enabled');
const wh = flag('push_webhook_enabled');
const fwd = flag('push_forward_enabled');
const aiEnabled = flag('ai_enabled');
const spamEnabled = flag('spam_enabled');
const spamSkipPush = flag('spam_skip_push');
const spamHideInbox = flag('spam_hide_inbox');

/* ── Workers AI 垃圾侦测 ─────────────────────────────── */
const aiStatus = ref<AiStatus | null>(null);
const aiTesting = ref(false);
const aiTest = ref<AiTestResult | null>(null);
const testMail = ref({
  from: 'promo@deals.example',
  subject: 'Congratulations! You have WON a FREE gift!!!',
  text: 'Act now, limited time offer. Click here to claim your prize. 100% free, guaranteed!',
});

async function loadAiStatus() {
  aiStatus.value = await api.get<AiStatus>('/system/ai/status').catch(() => null);
}

async function runAiTest() {
  aiTesting.value = true;
  try {
    aiTest.value = await api.post<AiTestResult>('/system/ai/test', testMail.value);
    await loadAiStatus();
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    aiTesting.value = false;
  }
}

const isAdmin = computed(() => store.me?.role === 'admin');

/* ── 主题：改取色器即时预览，保存后才落库 ───────────────── */
const theme = ref<ThemeSpec>({ primary: '#14b8a6', accent: '#5eead4', surface: '#0b1114', radius: 6 });
const presets = THEME_PRESETS;

watch(
  theme,
  (t) => applyTheme(t, uiStyleFromSettings(s.value)),
  { deep: true },
);

const activePreset = computed(() =>
  presets.find(
    (p) =>
      p.spec.primary.toLowerCase() === theme.value.primary.toLowerCase() &&
      p.spec.accent.toLowerCase() === theme.value.accent.toLowerCase() &&
      p.spec.surface.toLowerCase() === theme.value.surface.toLowerCase(),
  )?.key ?? '',
);

function usePreset(p: (typeof presets)[number]) {
  theme.value = { ...p.spec };
}

/** 当前主色推导出的色阶，用于直观确认自定义色生效 */
const scale = computed(() => buildScale(theme.value.primary));
const accentScale = computed(() => buildAccent(theme.value.accent));
const surfaceScale = computed(() => buildSurface(theme.value.surface));

/** hex 输入框允许手填，非法值不参与预览（避免半截输入把界面搞花） */
function onHexInput(which: 'primary' | 'accent' | 'surface', v: string) {
  const t = v.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(t)) theme.value[which] = t.toLowerCase();
}

/** 界面风格一键切换：同时换预设主题、写 ui_style、立即保存 */
const currentStyle = computed<UiStyle>(() => uiStyleFromSettings(s.value));
async function switchStyle(style: UiStyle) {
  const spec = presets.find((p) => p.key === (style === 'tech' ? 'tech' : 'graphite'))?.spec;
  if (spec) theme.value = { ...spec };
  s.value.ui_style = style;
  await save();
}

/** 从已保存的设置同步一次（进入页面 / 保存成功后） */
function syncTheme() {
  theme.value = themeFromSettings(s.value);
}

async function load() {
  loading.value = true;
  try {
    s.value = await api.get<SettingsMap>('/system/settings');
    syncTheme();
    if (isAdmin.value) {
      storage.value = await api.get<StorageStatus>('/system/storage').catch(() => null);
      await loadAiStatus();
    }
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    loading.value = false;
  }
}

async function save(keys?: string[]) {
  saving.value = true;
  try {
    const patch: SettingsMap = {};
    // 先铺开已有设置，再用主题面板的当前值覆盖。
    // 顺序反过来的话，s.value 里的旧主题色会把上面刚取到的新值盖掉
    // —— 表现为「改了颜色、闪一下又变回暖赭」。
    const src = keys ?? Object.keys(s.value);
    for (const k of src) patch[k] = s.value[k];
    if (!keys || keys.includes('theme')) {
      patch.theme_primary = theme.value.primary;
      patch.theme_accent = theme.value.accent;
      patch.theme_surface = theme.value.surface;
      patch.theme_radius = String(theme.value.radius);
    }
    const r = await api.put<{ settings: SettingsMap }>('/system/settings', patch);
    s.value = r.settings;
    syncTheme();
    toast('已保存', 'ok');
    if (keys?.some((k) => k.startsWith('storage_') || k.startsWith('s3_'))) {
      storage.value = await api.get<StorageStatus>('/system/storage').catch(() => null);
      await loadAiStatus();
    }
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    saving.value = false;
  }
}

async function resetAll() {
  if (!confirm('确定要把所有设置恢复为默认值吗？密钥会被清空。')) return;
  try {
    const r = await api.post<{ settings: SettingsMap }>('/system/settings/reset');
    s.value = r.settings;
    syncTheme();
    toast('已恢复默认', 'ok');
  } catch (e) {
    toast((e as Error).message, 'err');
  }
}

/* ── 登录背景上传 ───────────────────────────────────── */
async function onPickFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) return toast('图片不能超过 4MB', 'err');
  bgUploading.value = true;
  try {
    const b64 = await new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('读取失败'));
      fr.readAsDataURL(file);
    });
    const r = await api.post<{ url: string; hint?: string }>('/system/upload', {
      data: b64,
      mime: file.type,
    });
    s.value.login_bg = r.url;
    await save(['login_bg']);
    if (r.hint) toast(r.hint, 'err');
  } catch (err) {
    toast((err as Error).message, 'err');
  } finally {
    bgUploading.value = false;
    if (input) input.value = '';
  }
}

const opacityPercent = computed({
  get: () => Math.round(Number(s.value.login_opacity || 0.92) * 100),
  set: (v: number) => { s.value.login_opacity = String(v / 100); },
});

onMounted(load);
</script>

<template>
  <div class="mx-auto max-w-3xl p-5 md:p-8">
    <header class="mb-6 flex items-start justify-between gap-4">
      <div>
        <h1 class="text-lg font-semibold text-ink-900">系统设置</h1>
        <p class="mt-0.5 text-xs text-ink-500">站点外观、登录方式、人机验证与存储配置</p>
      </div>
      <div class="flex shrink-0 gap-2">
        <button class="btn-ghost" :disabled="saving" @click="load">重新加载</button>
        <button class="btn-primary" :disabled="saving" @click="save()">
          {{ saving ? '保存中…' : '保存全部' }}
        </button>
      </div>
    </header>

    <p v-if="loading" class="py-10 text-center text-sm text-ink-500">加载中…</p>

    <div v-else class="space-y-4">
      <!-- ── 主题 ─────────────────────────────────── -->
      <Section title="主题" desc="改动即时预览，点「保存全部」后写入">
        <!-- 界面风格：一键切，不用去猜该选哪个预设 -->
        <div class="mb-5 grid gap-2 md:grid-cols-2">
          <button
            class="group rounded-card border p-3 text-left transition"
            :class="currentStyle === 'tech' ? 'border-henna-500 bg-henna-500/10' : 'border-sand-200 hover:bg-sand-100'"
            :disabled="saving"
            @click="switchStyle('tech')"
          >
            <div class="flex items-center gap-2">
              <span class="status-dot"></span>
              <span class="text-sm font-semibold text-ink-900">科技夜航</span>
              <span v-if="currentStyle === 'tech'" class="chip-ok">当前</span>
            </div>
            <p class="mt-1 text-[11px] leading-relaxed text-ink-500">
              深色底 + 细网格 + 发光边 + 顶部 HUD 状态条，等宽仪表盘风。推荐。
            </p>
          </button>
          <button
            class="rounded-card border p-3 text-left transition"
            :class="currentStyle === 'light' ? 'border-henna-500 bg-henna-500/10' : 'border-sand-200 hover:bg-sand-100'"
            :disabled="saving"
            @click="switchStyle('light')"
          >
            <div class="flex items-center gap-2">
              <span class="text-sm font-semibold text-ink-900">清爽浅色</span>
              <span v-if="currentStyle === 'light'" class="chip-ok">当前</span>
            </div>
            <p class="mt-1 text-[11px] leading-relaxed text-ink-500">
              白卡片 + 浅灰底，无 HUD 状态条。适合白天或投屏展示。
            </p>
          </button>
        </div>

        <p class="eyebrow mb-2">配色预设</p>
        <div class="mb-4 flex flex-wrap gap-2">
          <button
            v-for="p in presets"
            :key="p.key"
            class="rounded-lg border px-3 py-1.5 text-xs font-medium transition"
            :class="activePreset === p.key ? 'border-henna-500 bg-henna-500/10 text-henna-600' : 'border-sand-200 text-ink-500 hover:bg-sand-100'"
            @click="usePreset(p)"
          >
            {{ p.name }}
          </button>
        </div>

        <div class="grid gap-3 md:grid-cols-3">
          <div>
            <label class="label">主色</label>
            <div class="flex items-center gap-2">
              <input v-model="theme.primary" type="color" class="h-8 w-8 shrink-0 rounded border border-sand-300" />
              <input
                :value="theme.primary"
                class="input font-mono text-xs"
                placeholder="#b4462f"
                @input="onHexInput('primary', ($event.target as HTMLInputElement).value)"
              />
            </div>
          </div>
          <div>
            <label class="label">点缀色</label>
            <div class="flex items-center gap-2">
              <input v-model="theme.accent" type="color" class="h-8 w-8 shrink-0 rounded border border-sand-300" />
              <input
                :value="theme.accent"
                class="input font-mono text-xs"
                placeholder="#c97b3c"
                @input="onHexInput('accent', ($event.target as HTMLInputElement).value)"
              />
            </div>
          </div>
          <div>
            <label class="label">页面底色</label>
            <div class="flex items-center gap-2">
              <input v-model="theme.surface" type="color" class="h-8 w-8 shrink-0 rounded border border-sand-300" />
              <input
                :value="theme.surface"
                class="input font-mono text-xs"
                placeholder="#faf6f1"
                @input="onHexInput('surface', ($event.target as HTMLInputElement).value)"
              />
            </div>
          </div>
        </div>

        <!-- 推导出的色阶 -->
        <div class="mt-3 space-y-1.5">
          <div class="flex items-center gap-2">
            <span class="w-14 shrink-0 text-[11px] text-ink-500">主色阶</span>
            <div class="flex flex-1 overflow-hidden rounded-lg">
              <div
                v-for="(v, k) in scale"
                :key="k"
                class="h-6 flex-1"
                :style="{ backgroundColor: v }"
                :title="`${k} ${v}`"
              />
            </div>
          </div>
          <div class="flex items-center gap-2">
            <span class="w-14 shrink-0 text-[11px] text-ink-500">点缀</span>
            <div class="flex flex-1 overflow-hidden rounded-lg">
              <div
                v-for="(v, k) in accentScale"
                :key="k"
                class="h-6 flex-1"
                :style="{ backgroundColor: v }"
                :title="`${k} ${v}`"
              />
            </div>
          </div>
          <div class="flex items-center gap-2">
            <span class="w-14 shrink-0 text-[11px] text-ink-500">底色</span>
            <div class="flex flex-1 overflow-hidden rounded-lg border border-sand-200">
              <div
                v-for="(v, k) in surfaceScale"
                :key="k"
                class="h-6 flex-1"
                :style="{ backgroundColor: v }"
                :title="`${k} ${v}`"
              />
            </div>
          </div>
        </div>

        <div class="mt-3">
          <label class="label">卡片圆角 · {{ theme.radius }}px</label>
          <input v-model.number="theme.radius" type="range" min="0" max="28" step="2" class="w-full accent-henna-500" />
        </div>

        <!-- 预览 -->
        <div class="mt-4 rounded-lg border border-sand-200 p-4">
          <p class="mb-2.5 text-[11px] text-ink-500">预览</p>
          <div class="flex flex-wrap items-center gap-2">
            <button class="btn-primary !px-3 !py-1.5 text-xs">主按钮</button>
            <button class="btn-ghost !px-3 !py-1.5 text-xs">次级</button>
            <button class="btn-danger !px-3 !py-1.5 text-xs">危险</button>
            <span class="chip-ok">正常</span>
            <span class="chip-warn">警告</span>
            <span class="chip-err">错误</span>
          </div>
          <div class="mt-3 flex gap-2">
            <input class="input !py-1.5 text-xs" placeholder="输入框" readonly />
            <div class="card flex-1 px-3 py-2 text-xs text-ink-500">卡片 · 圆角随设置变化</div>
          </div>
        </div>

        <p class="mt-2 text-[11px] leading-relaxed text-ink-500">
          色阶由主色自动推导，主色过亮时按钮文字会自动转为深色以保证可读。
        </p>
      </Section>

      <!-- ── 基本设置 ─────────────────────────────── -->
      <Section title="基本设置" desc="控制注册与邮箱地址的分配方式">
        <div class="mb-3">
          <label class="label">网站标题</label>
          <input v-model="s.site_title" class="input" placeholder="Henna Mail" />
        </div>
        <div class="space-y-0.5">
          <Toggle v-model="allowRegister" label="开放用户注册" hint="关闭后新用户无法自助注册" />
          <Toggle v-model="requireInvite" label="注册需邀请码" />
          <Toggle v-model="hideLoginDomain" label="隐藏登录域名" hint="邮箱地址列表中不显示域名部分" />
          <Toggle v-model="multiAddress" label="多号模式" hint="允许用户创建多个邮箱地址" />
        </div>
        <div v-if="multiAddress" class="mt-3">
          <label class="label">每用户地址上限</label>
          <input v-model="s.multi_address_limit" class="input w-32" type="number" min="1" max="999" />
        </div>
      </Section>

      <!-- ── 网站公告 ─────────────────────────────── -->
      <Section title="网站公告" desc="开启后用户登录时弹出提示">
        <Toggle v-model="noticeEnabled" label="启用公告弹窗" />
        <textarea
          v-if="noticeEnabled"
          v-model="s.site_notice_content"
          class="input mt-3 min-h-[88px]"
          placeholder="公告内容，支持纯文本"
        />
      </Section>

      <!-- ── 个性化 ───────────────────────────────── -->
      <Section title="个性化" desc="登录页左半边的背景与右侧面板样式">
        <div class="mb-3">
          <label class="label">登录背景</label>
          <select v-model="s.login_bg_mode" class="input">
            <option value="builtin">内置晴空（默认，无需联网）</option>
            <option value="custom">自定义图片（链接或上传）</option>
            <option value="api">每日一图（外部接口）</option>
          </select>
        </div>

        <template v-if="s.login_bg_mode === 'custom'">
          <label class="label">图片地址</label>
          <div class="flex flex-wrap items-center gap-2">
            <input v-model="s.login_bg" class="input flex-1" placeholder="在线图片链接，或点击下方上传" />
            <input ref="fileInput" type="file" accept="image/*" class="hidden" @change="onPickFile" />
            <button class="btn-ghost" :disabled="bgUploading" @click="fileInput?.click()">
              {{ bgUploading ? '上传中…' : '本地上传' }}
            </button>
          </div>
          <div v-if="s.login_bg" class="mt-3 overflow-hidden rounded-lg border border-sand-200">
            <img :src="s.login_bg" alt="登录背景预览" class="h-32 w-full object-cover" />
          </div>
          <p class="mt-1.5 text-[11px] text-ink-500">
            上传优先写入对象存储；未配置存储时小图（≤512KB）会内联保存。加载失败会自动回退到内置晴空。
          </p>
        </template>

        <div v-else-if="s.login_bg_mode === 'api'" class="space-y-1.5">
          <label class="label">图片接口地址</label>
          <input v-model="s.login_bg_api" class="input" placeholder="https://..." />
          <p class="text-[11px] leading-relaxed text-ink-500">
            返回一张图片的公开接口即可，每次刷新都会重新请求。
            注意：这会向第三方暴露访客 IP，介意的话请用前两种。
          </p>
        </div>

        <!-- 内置云层的配色与动态 -->
        <template v-if="s.login_bg_mode === 'builtin'">
          <div class="mt-4 rounded-lg border border-sand-200 p-3">
            <p class="mb-3 text-[11px] leading-relaxed text-ink-500">
              内置背景是 WebGL 云层（Aceternity UI · Cloud Shader）。
              不支持 WebGL 的设备会自动回退到 CSS 版晴空，不会白屏。
            </p>
            <div class="grid gap-3 md:grid-cols-3">
              <div>
                <label class="label">天空顶部</label>
                <div class="flex items-center gap-2">
                  <input v-model="s.login_shader_sky_top" type="color" class="h-8 w-8 shrink-0 rounded border border-sand-300" />
                  <input v-model="s.login_shader_sky_top" class="input" placeholder="#3876ba" />
                </div>
              </div>
              <div>
                <label class="label">天空底部</label>
                <div class="flex items-center gap-2">
                  <input v-model="s.login_shader_sky_bottom" type="color" class="h-8 w-8 shrink-0 rounded border border-sand-300" />
                  <input v-model="s.login_shader_sky_bottom" class="input" placeholder="#8cbfe8" />
                </div>
              </div>
              <div>
                <label class="label">云朵颜色</label>
                <div class="flex items-center gap-2">
                  <input v-model="s.login_shader_cloud" type="color" class="h-8 w-8 shrink-0 rounded border border-sand-300" />
                  <input v-model="s.login_shader_cloud" class="input" placeholder="#fbf8f2" />
                </div>
              </div>
            </div>
            <div class="mt-3 grid gap-3 md:grid-cols-2">
              <div>
                <label class="label">云朵数量 · {{ s.login_shader_count || '6' }}</label>
                <input v-model="s.login_shader_count" type="range" min="1" max="6" step="1" class="w-full accent-henna-500" />
              </div>
              <div>
                <label class="label">漂移速度 · {{ s.login_shader_speed || '1' }}×</label>
                <input v-model="s.login_shader_speed" type="range" min="0" max="3" step="0.1" class="w-full accent-henna-500" />
              </div>
            </div>
            <div class="mt-3 flex flex-wrap gap-2">
              <button
                class="btn-ghost !px-2.5 !py-1 text-xs"
                @click="s.login_shader_sky_top = '#3876ba'; s.login_shader_sky_bottom = '#8cbfe8'; s.login_shader_cloud = '#fbf8f2'"
              >
                默认晴空
              </button>
              <button
                class="btn-ghost !px-2.5 !py-1 text-xs"
                @click="s.login_shader_sky_top = '#1b2a4a'; s.login_shader_sky_bottom = '#5b7aa8'; s.login_shader_cloud = '#dfe6f2'"
              >
                暮色
              </button>
              <button
                class="btn-ghost !px-2.5 !py-1 text-xs"
                @click="s.login_shader_sky_top = '#b4462f'; s.login_shader_sky_bottom = '#e8a87c'; s.login_shader_cloud = '#fdf3ea'"
              >
                暖赭（品牌色）
              </button>
            </div>
          </div>
        </template>

        <div class="mt-4">
          <label class="label">右侧面板不透明度 · {{ opacityPercent }}%</label>
          <input v-model.number="opacityPercent" type="range" min="40" max="100" class="w-full accent-henna-500" />
        </div>
      </Section>

      <!-- ── Turnstile ────────────────────────────── -->
      <Section title="Turnstile 人机验证" desc="由 Cloudflare 提供，密钥在 Cloudflare 控制台申请">
        <Toggle v-model="turnstileEnabled" label="启用人机验证" />
        <template v-if="turnstileEnabled">
          <div class="mt-2 space-y-0.5">
            <Toggle v-model="turnstileLogin" label="登录时验证" />
            <Toggle v-model="turnstileRegister" label="注册时验证" />
          </div>
          <div class="mt-3 grid gap-3 md:grid-cols-2">
            <div>
              <label class="label">Site Key</label>
              <input v-model="s.turnstile_site_key" class="input" placeholder="0x4AAAAAAA..." />
            </div>
            <div>
              <label class="label">Secret Key</label>
              <input v-model="s.turnstile_secret_key" class="input" placeholder="0x4AAAAAAA..." />
              <p class="mt-1 text-[11px] text-ink-500">保存后仅显示后四位</p>
            </div>
          </div>
        </template>
      </Section>

      <!-- ── OAuth2 ───────────────────────────────── -->
      <Section title="OAuth2 第三方登录" desc="回调地址填 https://你的域名/api/oauth/&lt;provider&gt;/callback">
        <div class="space-y-4">
          <div class="rounded-lg border border-sand-200 p-3">
            <Toggle v-model="github" label="GitHub" />
            <div v-if="github" class="mt-2 grid gap-2 md:grid-cols-2">
              <input v-model="s.oauth_github_client_id" class="input" placeholder="Client ID" />
              <input v-model="s.oauth_github_secret" class="input" placeholder="Client Secret" />
            </div>
          </div>
          <div class="rounded-lg border border-sand-200 p-3">
            <Toggle v-model="google" label="Google" />
            <div v-if="google" class="mt-2 grid gap-2 md:grid-cols-2">
              <input v-model="s.oauth_google_client_id" class="input" placeholder="Client ID" />
              <input v-model="s.oauth_google_secret" class="input" placeholder="Client Secret" />
            </div>
          </div>
          <div class="rounded-lg border border-sand-200 p-3">
            <Toggle v-model="linuxdo" label="LinuxDo" />
            <div v-if="linuxdo" class="mt-2 grid gap-2 md:grid-cols-2">
              <input v-model="s.oauth_linuxdo_client_id" class="input" placeholder="Client ID" />
              <input v-model="s.oauth_linuxdo_secret" class="input" placeholder="Client Secret" />
            </div>
          </div>
        </div>
      </Section>

      <!-- ── 消息推送 ─────────────────────────────── -->
      <Section title="消息推送" desc="全局默认通道，用户的分发规则优先于此">
        <div class="space-y-4">
          <div class="rounded-lg border border-sand-200 p-3">
            <Toggle v-model="tg" label="Telegram 机器人" />
            <div v-if="tg" class="mt-2 grid gap-2 md:grid-cols-2">
              <input v-model="s.telegram_bot_token" class="input" placeholder="Bot Token" />
              <input v-model="s.telegram_chat_id" class="input" placeholder="Chat ID" />
            </div>
          </div>
          <div class="rounded-lg border border-sand-200 p-3">
            <Toggle v-model="wh" label="Webhook" />
            <input v-if="wh" v-model="s.webhook_url" class="input mt-2" placeholder="https://..." />
          </div>
          <div class="rounded-lg border border-sand-200 p-3">
            <Toggle v-model="fwd" label="转发到第三方邮箱" />
            <template v-if="fwd">
              <div class="mt-2 grid gap-2 md:grid-cols-2">
                <input v-model="s.forward_email" class="input" placeholder="目标邮箱" />
                <select v-model="s.forward_mode" class="input">
                  <option value="rule">仅按规则转发</option>
                  <option value="all">全部转发</option>
                </select>
              </div>
            </template>
          </div>
        </div>
      </Section>

      <!-- ── 对象存储 ─────────────────────────────── -->
      <Section title="对象存储" desc="附件与登录背景的存放位置">
        <div class="mb-3">
          <label class="label">存储类型</label>
          <select v-model="s.storage_type" class="input">
            <option value="r2">R2（Cloudflare 绑定）</option>
            <option value="s3">S3 兼容</option>
            <option value="none">不启用</option>
          </select>
        </div>
        <div v-if="storage" class="mb-3 rounded-lg bg-sand-100 p-3 text-[11px] leading-relaxed">
          <div>
            当前生效：
            <span :class="storage.effective === 'none' ? 'chip-warn' : 'chip-ok'">
              {{ storage.effective === 'none' ? '未启用' : storage.effective === 'r2' ? 'R2' : 'S3' }}
            </span>
            <span class="ml-2 text-ink-500">R2 绑定：{{ storage.r2Bound ? '是' : '否' }}</span>
          </div>
          <p class="mt-1 text-ink-500">{{ storage.hint }}</p>
        </div>
        <div class="mb-3">
          <label class="label">访问域名</label>
          <input v-model="s.storage_public_domain" class="input" placeholder="https://img.example.com" />
        </div>
        <div v-if="s.storage_type === 's3'" class="grid gap-3 md:grid-cols-2">
          <div>
            <label class="label">端点</label>
            <input v-model="s.s3_endpoint" class="input" placeholder="https://xxx.r2.cloudflarestorage.com" />
          </div>
          <div>
            <label class="label">区域</label>
            <input v-model="s.s3_region" class="input" placeholder="auto" />
          </div>
          <div>
            <label class="label">桶名</label>
            <input v-model="s.s3_bucket" class="input" />
          </div>
          <div>
            <label class="label">Access Key</label>
            <input v-model="s.s3_access_key" class="input" />
          </div>
          <div class="md:col-span-2">
            <label class="label">Secret Key</label>
            <input v-model="s.s3_secret_key" class="input" />
          </div>
        </div>
      </Section>

      <!-- ── Workers AI · 垃圾邮件侦测 ─────────────────── -->
      <Section title="Workers AI · 垃圾邮件侦测" desc="收信时用 Cloudflare Workers AI 分类；AI 不可用时自动回退到启发式规则，不影响收信">
        <!-- 运行状态 -->
        <div class="mb-4 rounded-card border border-sand-200 bg-sand-50 p-3 text-xs">
          <div class="flex flex-wrap items-center gap-2">
            <span
              class="chip"
              :class="aiStatus?.binding ? 'chip-ok' : aiStatus?.rest ? 'chip-warn' : 'chip-plain'"
            >
              {{ aiStatus?.mode ?? '检测中…' }}
            </span>
            <span v-if="aiStatus" class="text-ink-500">模型 {{ aiStatus.model }}</span>
            <span v-if="aiStatus" class="text-ink-500">阈值 {{ Math.round(aiStatus.threshold * 100) }}%</span>
          </div>
          <p class="mt-2 text-ink-500">{{ aiStatus?.hint ?? '正在读取运行状态…' }}</p>
        </div>

        <Toggle v-model="spamEnabled" label="启用垃圾邮件侦测" />

        <template v-if="spamEnabled">
          <div class="mt-3 grid gap-3 md:grid-cols-2">
            <div class="md:col-span-2">
              <label class="label">分类模型</label>
              <input v-model="s.spam_model" class="input" placeholder="@cf/meta/llama-3.1-8b-instruct" />
              <p class="mt-1 text-[11px] text-ink-500"> Workers AI 文本模型，需支持 messages 输入格式</p>
            </div>
            <div>
              <label class="label">判定阈值（{{ Math.round(Number(s.spam_threshold ?? 0.7) * 100) }}%）</label>
              <input v-model.number="s.spam_threshold" type="range" min="0.3" max="0.95" step="0.05" class="w-full accent-henna-500" />
              <p class="mt-1 text-[11px] text-ink-500">调高可减少误杀，调低更严格</p>
            </div>
            <div>
              <label class="label">处置动作</label>
              <select v-model="s.spam_action" class="input">
                <option value="mark">仅标记（推荐）</option>
                <option value="quarantine">隔离：标记且跳过转发推送</option>
                <option value="reject">直接丢弃（不入库）</option>
              </select>
            </div>
            <div>
              <label class="label">正文截取长度</label>
              <input v-model.number="s.spam_max_chars" type="number" min="200" max="4000" class="input" />
            </div>
            <div class="flex flex-col gap-2 md:col-span-2">
              <Toggle v-model="spamSkipPush" label="垃圾邮件不触发 Telegram / Webhook / 转发" />
              <Toggle v-model="spamHideInbox" label="收件箱隐藏垃圾邮件（可在「垃圾箱」查看）" />
            </div>
          </div>

          <!-- REST 兜底（仅未绑定 AI 时显示） -->
          <div v-if="aiStatus && !aiStatus.binding" class="mt-3 rounded-card border border-clay-300 bg-clay-500/100/5 p-3">
            <p class="mb-2 text-xs font-semibold text-ink-700">REST API 兜底（可选）</p>
            <div class="grid gap-2 md:grid-cols-2">
              <input v-model="s.ai_account_id" class="input" placeholder="Cloudflare Account ID" />
              <input v-model="s.ai_api_token" class="input" placeholder="API Token（留空则用环境变量）" />
            </div>
            <p class="mt-2 text-[11px] text-ink-500">
              没填也能用 —— 会退回内置启发式规则。或在仓库变量设 AI_BINDING=off 移除绑定。
            </p>
          </div>
        </template>

        <!-- 现场测试 -->
        <div class="mt-4 rounded-card border border-sand-200 p-3">
          <div class="mb-2 flex items-center justify-between">
            <span class="text-xs font-semibold text-ink-700">测试分类</span>
            <button class="btn-ghost !px-2.5 !py-1 text-xs" :disabled="aiTesting" @click="runAiTest">
              {{ aiTesting ? '判定中…' : '跑一次' }}
            </button>
          </div>
          <div class="grid gap-2 md:grid-cols-2">
            <input v-model="testMail.from" class="input !text-xs" placeholder="发件人" />
            <input v-model="testMail.subject" class="input !text-xs" placeholder="主题" />
            <textarea v-model="testMail.text" class="input min-h-[64px] !text-xs md:col-span-2" placeholder="正文" />
          </div>
          <div v-if="aiTest" class="mt-3 flex flex-wrap items-center gap-2 text-xs">
            <span class="chip" :class="aiTest.spam ? 'chip-err' : 'chip-ok'">
              {{ aiTest.spam ? '判定：垃圾' : '判定：正常' }}
            </span>
            <span class="text-ink-600">置信度 {{ Math.round(aiTest.score * 100) }}%</span>
            <span class="chip-plain">来源 {{ aiTest.source === 'ai' ? 'Workers AI' : aiTest.source === 'heuristic' ? '启发式规则' : '未启用' }}</span>
            <span class="text-ink-500">{{ aiTest.reason }}</span>
          </div>
        </div>
      </Section>

      <!-- ── Workers AI · 验证码识别 ───────────────────── -->
      <Section title="Workers AI · 验证码识别" desc="识别登录验证码图片的内容（与垃圾侦测共用同一份 AI 凭据）">
        <Toggle v-model="aiEnabled" label="启用验证码识别" />
        <template v-if="aiEnabled">
          <div class="mt-3 grid gap-3 md:grid-cols-2">
            <div>
              <label class="label">模型</label>
              <input v-model="s.ai_model" class="input" placeholder="@cf/llava-hf/llava-1.5-7b-hf" />
            </div>
            <div>
              <label class="label">Account ID</label>
              <input v-model="s.ai_account_id" class="input" placeholder="留空用环境变量" />
            </div>
            <div class="md:col-span-2">
              <label class="label">API Token</label>
              <input v-model="s.ai_api_token" class="input" placeholder="留空用环境变量" />
            </div>
          </div>
        </template>
      </Section>

      <!-- ── 关于 ─────────────────────────────────── -->
      <Section title="关于">
        <dl class="space-y-2 text-sm">
          <div class="flex justify-between border-b border-sand-100 pb-2">
            <dt class="text-ink-500">版本</dt>
            <dd class="font-medium">v1.0.0</dd>
          </div>
          <div class="flex justify-between border-b border-sand-100 pb-2">
            <dt class="text-ink-500">发信调度</dt>
            <dd>{{ store.config?.strategy ?? 'priority' }}</dd>
          </div>
          <div class="flex justify-between border-b border-sand-100 pb-2">
            <dt class="text-ink-500">托管域名</dt>
            <dd>{{ store.config?.domains?.join('、') || '未配置' }}</dd>
          </div>
        </dl>
        <div class="mt-4 flex flex-wrap gap-2">
          <a class="btn-ghost" href="https://github.com/wcvjk8tnz8-create/henna" target="_blank" rel="noreferrer">Github</a>
          <button class="btn-ghost" @click="resetAll">恢复默认设置</button>
        </div>
      </Section>
    </div>
  </div>
</template>
