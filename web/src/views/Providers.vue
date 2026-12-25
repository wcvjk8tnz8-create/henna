<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, type ProviderItem, type ProviderMeta } from '../api';
import { store, toast } from '../store';

const items = ref<ProviderItem[]>([]);
const metas = ref<ProviderMeta[]>([]);
const showAdd = ref(false);
const editing = ref<ProviderItem | null>(null);
const kind = ref('resend');
const name = ref('');
const form = ref<Record<string, string>>({});
const weight = ref(100);
const testTo = ref('');

const isAdmin = computed(() => store.me?.role === 'admin');
const meta = computed(() => metas.value.find((m) => m.kind === kind.value));

async function load() {
  try {
    items.value = await api.get<ProviderItem[]>('/provider');
    if (!metas.value.length) metas.value = await api.get<ProviderMeta[]>('/provider/meta');
  } catch (e) {
    toast((e as Error).message, 'err');
  }
}

function resetForm() {
  kind.value = 'resend';
  name.value = '';
  form.value = {};
  weight.value = 100;
}

async function create() {
  if (!meta.value) return;
  for (const f of meta.value.fields) {
    if (f.required && !form.value[f.key]) return toast(`缺少必填项：${f.label}`, 'err');
  }
  try {
    await api.post('/provider', { name: name.value, kind: kind.value, config: form.value, weight: weight.value, enabled: 1 });
    showAdd.value = false;
    resetForm();
    toast('服务商已添加');
    await load();
  } catch (e) {
    toast((e as Error).message, 'err');
  }
}

function startEdit(p: ProviderItem) {
  editing.value = p;
  form.value = { ...p.config };
  weight.value = p.weight;
  name.value = p.name;
}

async function saveEdit() {
  if (!editing.value) return;
  try {
    await api.put(`/provider/${editing.value.id}`, { name: name.value, config: form.value, weight: weight.value });
    editing.value = null;
    toast('已保存');
    await load();
  } catch (e) {
    toast((e as Error).message, 'err');
  }
}

async function toggle(p: ProviderItem) {
  await api.put(`/provider/${p.id}`, { enabled: p.enabled ? 0 : 1 });
  await load();
}

async function remove(p: ProviderItem) {
  if (!confirm(`删除服务商 ${p.name}？`)) return;
  await api.del(`/provider/${p.id}`);
  toast('已删除');
  await load();
}

async function test(p: ProviderItem) {
  if (!testTo.value) return toast('请填写测试收件人', 'err');
  try {
    const r = await api.post<{ success: boolean; error?: string }>(`/provider/${p.id}/test`, { to: testTo.value });
    toast(r.success ? `${p.name} 连通正常` : `失败：${r.error}`, r.success ? 'ok' : 'err');
    await load();
  } catch (e) {
    toast((e as Error).message, 'err');
  }
}

onMounted(load);
</script>

<template>
  <div class="mx-auto max-w-4xl p-4 md:p-8">
    <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold text-ink-900">发信服务商</h1>
        <p class="mt-1 text-xs text-ink-500">
          调度策略：<b class="text-henna-600">{{ store.config?.strategy === 'round_robin' ? '轮询平摊' : '优先级 + 自动故障转移' }}</b>
          · 失败会自动切换到下一个可用通道
        </p>
        <p class="mt-1 text-xs text-ink-500">
          第一次用？<RouterLink to="/setup" class="text-henna-600 underline">看 3 分钟引导</RouterLink>，
          从注册到发出第一封一步一步来。
        </p>
      </div>
      <button v-if="isAdmin" class="btn-primary" @click="showAdd = true">添加服务商</button>
    </div>

    <!-- 「为什么进垃圾箱」：TG 反馈里第二条，答案其实在发信商后台 -->
    <details class="card mb-4 p-4">
      <summary class="cursor-pointer text-sm font-semibold text-ink-900">为什么发出去的信都进垃圾箱？</summary>
      <div class="mt-3 space-y-2 text-xs leading-relaxed text-ink-600">
        <p>1. 到发信商后台<b>验证你的发件域名</b>，把它给的 SPF / DKIM / DMARC 三条 DNS 记录加好，等生效再发。</p>
        <p>2. 发件人必须用你验证过的域名，别用 <code>workers.dev</code>、QQ 邮箱、Gmail 这类不属于自己的地址。</p>
        <p>3. 第一封先发给自己看落点；内容别一上来就堆链接、全大写、「免费中奖」这类词。</p>
        <p>4. 还是收不到，去 Resend / Brevo 的投递日志看拒收原因，比在这里猜准得多。</p>
        <p class="border-t border-sand-200 pt-2 text-[11px] text-ink-500">
          这一条和 Henna Mail 本身无关：信是发信商送出去的，信誉分也记在它那边。
        </p>
      </div>
    </details>

    <div class="card mb-4 p-4">
      <label class="label">发送连通性测试的目标邮箱</label>
      <div class="flex gap-2">
        <input v-model="testTo" class="input" placeholder="test@example.com" />
      </div>
    </div>

    <!-- 通道卡片 -->
    <div class="grid gap-3 md:grid-cols-2">
      <div v-for="p in items" :key="p.id" class="card p-4">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="text-sm font-semibold text-ink-900">{{ p.name }}</span>
              <span :class="p.enabled ? 'chip-ok' : 'chip-warn'">{{ p.enabled ? '启用' : '停用' }}</span>
            </div>
            <div class="mt-0.5 text-xs text-ink-500">{{ p.label }} · 权重 {{ p.weight }}</div>
          </div>
          <span class="shrink-0 rounded-lg bg-sand-100 px-2 py-1 text-xs text-ink-700">今日 {{ p.daily_used }} 封</span>
        </div>

        <p v-if="p.last_error" class="mt-2 truncate text-xs text-henna-600" :title="p.last_error">
          最近错误：{{ p.last_error }}
        </p>

        <div v-if="isAdmin" class="mt-3 flex flex-wrap gap-1.5">
          <button class="btn-ghost !px-2.5 !py-1 text-xs" @click="startEdit(p)">编辑</button>
          <button class="btn-ghost !px-2.5 !py-1 text-xs" @click="toggle(p)">{{ p.enabled ? '停用' : '启用' }}</button>
          <button class="btn-ghost !px-2.5 !py-1 text-xs" @click="test(p)">测试</button>
          <button class="btn-danger !px-2.5 !py-1 text-xs" @click="remove(p)">删除</button>
        </div>
      </div>
      <div v-if="!items.length" class="card p-6 md:col-span-2">
        <div class="text-sm font-semibold text-ink-900">还没有发信服务商 —— 现在一封信也发不出去</div>
        <p class="mt-1 text-xs leading-relaxed text-ink-500">
          Henna Mail 负责收信和管地址，<b>投递要靠 Resend / Brevo 这类发信商</b>。
          注册一个 → 拿 API Key → 回来点「添加服务商」粘进去，就能发了。
        </p>
        <div class="mt-4 grid gap-3 md:grid-cols-2">
          <div class="rounded-xl border border-sand-200 p-3">
            <div class="text-sm font-semibold text-ink-900">Resend <span class="text-[11px] font-normal text-ink-500">（最省事）</span></div>
            <p class="mt-1 text-[11px] text-ink-500">注册 → API Keys 创建一个 Key → Domains 验证域名</p>
            <div class="mt-2 flex flex-wrap gap-x-3 text-[11px]">
              <a href="https://resend.com/signup" target="_blank" rel="noopener" class="text-henna-600 hover:underline">注册 ↗</a>
              <a href="https://resend.com/api-keys" target="_blank" rel="noopener" class="text-henna-600 hover:underline">拿 API Key ↗</a>
              <a href="https://resend.com/domains" target="_blank" rel="noopener" class="text-henna-600 hover:underline">验证域名 ↗</a>
            </div>
          </div>
          <div class="rounded-xl border border-sand-200 p-3">
            <div class="text-sm font-semibold text-ink-900">Brevo <span class="text-[11px] font-normal text-ink-500">（还能顺带收信）</span></div>
            <p class="mt-1 text-[11px] text-ink-500">注册 → 「SMTP &amp; API」里建 Key → Senders 验证域名</p>
            <div class="mt-2 flex flex-wrap gap-x-3 text-[11px]">
              <a href="https://www.brevo.com/" target="_blank" rel="noopener" class="text-henna-600 hover:underline">注册 ↗</a>
              <a href="https://app.brevo.com/settings/keys/api" target="_blank" rel="noopener" class="text-henna-600 hover:underline">拿 API Key ↗</a>
              <a href="https://app.brevo.com/senders" target="_blank" rel="noopener" class="text-henna-600 hover:underline">验证域名 ↗</a>
            </div>
          </div>
        </div>
        <div class="mt-4 flex flex-wrap items-center gap-2">
          <button v-if="isAdmin" class="btn-primary !py-1.5 text-xs" @click="showAdd = true">添加服务商</button>
          <RouterLink to="/setup" class="btn-ghost !py-1.5 text-xs">看图文引导</RouterLink>
          <span class="text-[11px] text-ink-500">只想先试试界面？类型选「自测通道」，但它不会真的发信。</span>
        </div>
      </div>
    </div>

    <!-- 新增面板 -->
    <div v-if="showAdd" class="fixed inset-0 z-40 grid place-items-center bg-ink-900/40 p-4" @click.self="showAdd = false">
      <div class="card w-full max-w-md p-5">
        <h2 class="mb-4 text-base font-semibold">添加发信服务商</h2>
        <div class="space-y-3">
          <div>
            <label class="label">类型</label>
            <select v-model="kind" class="input" @change="form = {}">
              <option v-for="m in metas" :key="m.kind" :value="m.kind">{{ m.label }}</option>
            </select>
          </div>
          <div>
            <label class="label">备注名称</label>
            <input v-model="name" class="input" :placeholder="meta?.label" />
          </div>
          <div v-for="f in meta?.fields ?? []" :key="f.key">
            <label class="label">{{ f.label }}<span v-if="f.required" class="text-henna-500"> *</span></label>
            <select v-if="f.type === 'select'" v-model="form[f.key]" class="input">
              <option v-for="o in f.options" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
            <input v-else v-model="form[f.key]" class="input" :type="f.type" :placeholder="f.placeholder" />
            <p v-if="f.hint" class="mt-1 text-[11px] text-ink-500">{{ f.hint }}</p>
          </div>
          <div>
            <label class="label">权重（越大越优先）</label>
            <input v-model.number="weight" type="number" class="input" />
          </div>
        </div>
        <div class="mt-5 flex justify-end gap-2">
          <button class="btn-ghost" @click="showAdd = false">取消</button>
          <button class="btn-primary" @click="create">保存</button>
        </div>
      </div>
    </div>

    <!-- 编辑面板 -->
    <div v-if="editing" class="fixed inset-0 z-40 grid place-items-center bg-ink-900/40 p-4" @click.self="editing = null">
      <div class="card w-full max-w-md p-5">
        <h2 class="mb-4 text-base font-semibold">编辑 · {{ editing.name }}</h2>
        <div class="space-y-3">
          <div>
            <label class="label">备注名称</label>
            <input v-model="name" class="input" />
          </div>
          <div>
            <label class="label">权重</label>
            <input v-model.number="weight" type="number" class="input" />
          </div>
          <template v-for="m in metas.filter((x) => x.kind === editing?.kind)" :key="m.kind">
            <div v-for="f in m.fields" :key="f.key">
              <label class="label">{{ f.label }}</label>
              <select v-if="f.type === 'select'" v-model="form[f.key]" class="input">
                <option v-for="o in f.options" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
              <input v-else v-model="form[f.key]" class="input" :type="f.type" :placeholder="f.placeholder" />
              <p class="mt-1 text-[11px] text-ink-500">密钥留空表示不修改</p>
            </div>
          </template>
        </div>
        <div class="mt-5 flex justify-end gap-2">
          <button class="btn-ghost" @click="editing = null">取消</button>
          <button class="btn-primary" @click="saveEdit">保存</button>
        </div>
      </div>
    </div>
  </div>
</template>
