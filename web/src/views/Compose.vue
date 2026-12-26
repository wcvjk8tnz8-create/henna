<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, type Address, type ProviderItem, type SetupStatus } from '../api';
import { loadSetup, store, toast } from '../store';

const route = useRoute();
const router = useRouter();
const draftId = ref<number | undefined>(undefined);
const savingDraft = ref(false);

const addresses = ref<Address[]>([]);
const providers = ref<ProviderItem[]>([]);
const from = ref('');
const to = ref('');
const subject = ref('');
const body = ref('');
const mode = ref<'html' | 'text'>('html');
const bulk = ref(false);
const providerId = ref<number | undefined>(undefined);
const sending = ref(false);
const result = ref<{ success: boolean; provider: string; error?: string; attempts?: unknown } | null>(null);
const setup = ref<SetupStatus | null>(null);

const isAdmin = () => store.me?.role === 'admin';
/** 发不出信时，写信页要主动说清楚原因，而不是等点了发送才丢一句 502 */
const blocked = () => {
  const s = setup.value;
  if (!s) return null;
  if (!s.canSend) {
    return s.onlySelfTest
      ? '目前只配了「自测通道」，它只记录日志、不会真的把信送出去。加一个真实发信服务商就好了。'
      : 'Henna Mail 自己不投递邮件，要先接一个发信服务商（Resend / Brevo），把 API Key 填进来才能发信。';
  }
  if (!s.hasAddress) return '你还没有自己的邮箱地址，先建一个作为发件人。';
  return null;
};
/** 最近联系过的人，点一下追加到收件人（TG 反馈：不知道发给谁） */
function addContact(email: string) {
  const cur = to.value.trim();
  const exists = cur.split(/[\s,;\n]+/).some((x) => x.toLowerCase() === email.toLowerCase());
  if (exists) return;
  to.value = cur ? `${cur.replace(/[\s,;]+$/, '')}, ${email}` : email;
}
const noProviderError = () =>
  !!result.value && !result.value.success && /没有已启用|无可用|自测|noop/i.test(result.value.error ?? '');

onMounted(async () => {
  try {
    // scope=mine：只列自己的地址。管理员默认会拿到全站地址，
    // 那样发件人下拉里会出现别人的邮箱（后端现在也会拒绝，但选不到更干净）。
    addresses.value = await api.get<Address[]>('/mailbox?scope=mine');
    if (addresses.value[0]) from.value = addresses.value[0].address;
    providers.value = await api.get<ProviderItem[]>('/provider');
    setup.value = await loadSetup();

    // 从草稿箱跳转过来：回填内容
    const d = route.query.draft;
    if (d) {
      draftId.value = Number(d);
      to.value = String(route.query.to ?? '');
      subject.value = String(route.query.subject ?? '');
      body.value = String(route.query.body ?? '');
      toast('已载入草稿');
    }
  } catch (e) {
    toast((e as Error).message, 'err');
  }
});

/** 保存草稿（有 id 则更新，否则新建） */
async function saveDraft() {
  if (!to.value && !subject.value && !body.value) return toast('内容为空，无需保存', 'err');
  savingDraft.value = true;
  try {
    const r = await api.post<{ id: number }>('/message/draft', {
      id: draftId.value,
      to: to.value,
      subject: subject.value,
      from: from.value,
      text: mode.value === 'text' ? body.value : undefined,
      html: mode.value === 'html' ? body.value : undefined,
    });
    draftId.value = r.id;
    toast('草稿已保存', 'ok');
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    savingDraft.value = false;
  }
}

/** 发送成功后清掉草稿 */
async function dropDraft() {
  if (!draftId.value) return;
  await api.del(`/message/draft/${draftId.value}`).catch(() => undefined);
  draftId.value = undefined;
}

const recipients = () =>
  to.value
    .split(/[\s,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

async function send() {
  const list = recipients();
  if (!from.value) return toast('请选择发件地址', 'err');
  if (!list.length) return toast('请填写收件人', 'err');
  if (!subject.value) return toast('请填写主题', 'err');
  sending.value = true;
  result.value = null;
  try {
    const payload = {
      from: from.value,
      to: list,
      subject: subject.value,
      html: mode.value === 'html' ? body.value : undefined,
      text: mode.value === 'text' ? body.value : undefined,
      providerId: providerId.value,
    };
    if (bulk.value && list.length > 1) {
      const r = await api.post<{ total: number; success: number; failed: number }>('/send/bulk', payload);
      result.value = { success: r.failed === 0, provider: `批量 ${r.success}/${r.total} 成功` };
      toast(`群发完成：成功 ${r.success} / 失败 ${r.failed}`, r.failed === 0 ? 'ok' : 'err');
    } else {
      const r = await api.post<{ success: boolean; provider: string; error?: string; attempts?: unknown }>('/send', payload);
      result.value = r;
      toast(r.success ? '发送成功' : `发送失败：${r.error ?? '未知错误'}`, r.success ? 'ok' : 'err');
      if (r.success) {
        await dropDraft();
        router.push('/');
      }
    }
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <div class="mx-auto max-w-3xl p-4 md:p-8">
    <h1 class="mb-5 text-xl font-semibold text-ink-900">写信 · 邮件分发</h1>

    <!-- 发不出信时先把话说清楚：TG 反馈里最常见的一条就是「能收不能发」 -->
    <div v-if="blocked()" class="card mb-4 border-l-4 border-l-henna-500 p-4">
      <div class="flex items-start gap-3">
        <div class="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-henna-500/10 text-henna-600">
          <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M12 9v4m0 4h.01M10.3 3.9L2.4 17.5A2 2 0 004.1 20.5h15.8a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" stroke-linecap="round" />
          </svg>
        </div>
        <div class="min-w-0 flex-1">
          <div class="text-sm font-semibold text-ink-900">现在还发不出信</div>
          <p class="mt-1 text-xs leading-relaxed text-ink-600">{{ blocked() }}</p>
          <div class="mt-3 flex flex-wrap gap-2">
            <RouterLink to="/setup" class="btn-primary !py-1.5 text-xs">看 3 分钟引导</RouterLink>
            <RouterLink v-if="isAdmin()" to="/manage?tab=providers" class="btn-ghost !py-1.5 text-xs">去添加服务商</RouterLink>
            <RouterLink v-else-if="!setup?.hasAddress && isAdmin()" to="/mail?tab=addresses" class="btn-ghost !py-1.5 text-xs">去创建地址</RouterLink>
            <span v-if="!isAdmin()" class="text-[11px] text-ink-500">这一步需要管理员来配置</span>
          </div>
        </div>
      </div>
    </div>

    <div class="card p-5">
      <div class="grid gap-4 md:grid-cols-2">
        <div>
          <label class="label">发件地址</label>
          <select v-model="from" class="input">
            <option v-for="a in addresses" :key="a.id" :value="a.address">{{ a.address }}</option>
          </select>
          <p v-if="!addresses.length" class="mt-1 text-xs text-clay-600">还没有可用地址，请先到「邮箱 → 邮箱地址」创建</p>
        </div>
        <div>
          <label class="label">发信服务商</label>
          <select v-model="providerId" class="input">
            <option :value="undefined">按策略自动选择</option>
            <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.name }}（{{ p.label }}）</option>
          </select>
        </div>
      </div>

      <div class="mt-4">
        <label class="label">收件人 · 填对方完整邮箱</label>
        <textarea v-model="to" rows="2" class="input resize-y" placeholder="friend@gmail.com, class@example.com"></textarea>
        <p class="mt-1 text-xs text-ink-500">
          已识别 {{ recipients().length }} 个收件人 · 多个用逗号或换行隔开。不知道发给谁？填自己的另一个邮箱先试一封。
        </p>
        <div v-if="setup?.recentContacts?.length" class="mt-2">
          <div class="mb-1.5 text-[11px] font-medium text-ink-600">最近联系过（点击添加）</div>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="c in setup.recentContacts.slice(0, 8)"
              :key="c.email"
              type="button"
              class="rounded-full border border-sand-200 px-2.5 py-1 text-[11px] text-ink-600 hover:border-henna-400 hover:text-henna-600"
              @click="addContact(c.email)"
            >
              + {{ c.email }}
            </button>
          </div>
        </div>
      </div>

      <div class="mt-4">
        <label class="label">主题</label>
        <input v-model="subject" class="input" placeholder="邮件主题" />
      </div>

      <div class="mt-4">
        <div class="mb-1 flex items-center justify-between">
          <label class="label !mb-0">正文</label>
          <div class="flex gap-1 rounded-lg bg-sand-100 p-0.5">
            <button
              class="rounded px-2.5 py-1 text-xs font-medium"
              :class="mode === 'html' ? 'bg-[var(--ui-panel)] text-ink-900' : 'text-ink-500'"
              @click="mode = 'html'"
            >
              HTML
            </button>
            <button
              class="rounded px-2.5 py-1 text-xs font-medium"
              :class="mode === 'text' ? 'bg-[var(--ui-panel)] text-ink-900' : 'text-ink-500'"
              @click="mode = 'text'"
            >
              纯文本
            </button>
          </div>
        </div>
        <textarea v-model="body" rows="10" class="input resize-y font-mono text-[13px]" placeholder="<p>你好</p>"></textarea>
      </div>

      <div class="mt-4 flex flex-wrap items-center gap-4">
        <label class="flex items-center gap-2 text-sm text-ink-700">
          <input v-model="bulk" type="checkbox" class="accent-henna-500" />
          逐个分发（收件人互不可见）
        </label>
        <button class="btn-primary ml-auto" :disabled="sending" @click="send">
          {{ sending ? '发送中…' : bulk ? '开始群发' : '发送' }}
        </button>
        <button class="btn-ghost" :disabled="savingDraft" @click="saveDraft">
          {{ savingDraft ? '保存中…' : '存草稿' }}
        </button>
      </div>
    </div>

    <div v-if="result" class="card mt-4 p-4 text-sm">
      <div class="flex items-center gap-2">
        <span :class="result.success ? 'chip-ok' : 'chip-err'">{{ result.success ? '成功' : '失败' }}</span>
        <span class="text-ink-700">使用通道：{{ result.provider }}</span>
      </div>
      <p v-if="result.error" class="mt-2 text-xs text-henna-600">{{ result.error }}</p>
      <div v-if="noProviderError()" class="mt-3 rounded-lg bg-sand-100 p-3 text-xs text-ink-600">
        这不是邮件内容的问题，是<b>还没接真实发信服务商</b>。
        <RouterLink to="/setup" class="text-henna-600 underline">打开「开始使用」</RouterLink>
        跟着两步把 Resend 或 Brevo 的 API Key 填进去就行。
      </div>
      <details v-if="result.attempts" class="mt-2">
        <summary class="cursor-pointer text-xs text-ink-500">查看尝试明细</summary>
        <pre class="mt-2 overflow-auto rounded bg-sand-100 p-2 text-[11px]">{{ result.attempts }}</pre>
      </details>
    </div>
  </div>
</template>
