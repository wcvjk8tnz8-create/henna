<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, type SetupStatus } from '../api';
import { loadSetup, store, toast } from '../store';

const router = useRouter();
const status = ref<SetupStatus | null>(null);
const loading = ref(true);
const busy = ref(false);
const testTo = ref('');
const testResult = ref<{ ok: boolean; text: string } | null>(null);

const isAdmin = computed(() => store.me?.role === 'admin');
const percent = computed(() =>
  status.value ? Math.round((status.value.completed / status.value.total) * 100) : 0,
);

async function load() {
  loading.value = true;
  status.value = await loadSetup();
  loading.value = false;
}

onMounted(load);

function go(path: string) {
  router.push(path);
}

/** 「我已在发信商后台验证域名」——存进站点设置，换设备也记得 */
async function markDomainVerified() {
  if (!isAdmin.value) return;
  busy.value = true;
  try {
    await api.put('/system/settings', { setup_domain_verified: 'true' });
    toast('已记下：域名已验证', 'ok');
    await load();
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    busy.value = false;
  }
}

/** 第 4 步：发一封测试信，复用正式发信接口（同样计配额、同样写日志） */
async function sendTest() {
  const to = testTo.value.trim();
  const from = status.value?.myAddresses[0];
  if (!to || !to.includes('@')) return toast('填一个收件邮箱，例如 friend@gmail.com', 'err');
  if (!from) return toast('还没有发件地址，先完成第 1 步', 'err');
  if (!status.value?.canSend) return toast('还没接真实发信服务商，先完成第 2 步', 'err');
  busy.value = true;
  testResult.value = null;
  try {
    const r = await api.post<{ success: boolean; provider: string; error?: string }>('/send', {
      from,
      to: [to],
      subject: 'Henna Mail 测试信',
      text: '这是一封来自 Henna Mail 的测试邮件。收到就说明发信通道已经通了。',
    });
    testResult.value = r.success
      ? { ok: true, text: `已通过 ${r.provider} 发出，去 ${to} 看看收件箱（没有就看垃圾箱）` }
      : { ok: false, text: `发送失败：${r.error ?? '未知错误'}。到「邮箱 → 发信日志」能看到详细原因` };
    if (r.success) await load();
  } catch (e) {
    testResult.value = { ok: false, text: (e as Error).message };
  } finally {
    busy.value = false;
  }
}

const guide = [
  {
    name: 'Resend',
    desc: '最省事，免费额度够个人用。注册 → 拿 API Key → 验证域名，三步。',
    signup: 'https://resend.com/signup',
    key: 'https://resend.com/api-keys',
    domain: 'https://resend.com/domains',
  },
  {
    name: 'Brevo',
    desc: '老牌服务商，也能顺便收信。API Key 在「SMTP & API」里。',
    signup: 'https://www.brevo.com/',
    key: 'https://app.brevo.com/settings/keys/api',
    domain: 'https://app.brevo.com/senders',
  },
];

function stepDone(key: string) {
  return status.value?.steps.find((s) => s.key === key)?.done ?? false;
}
function stepHint(key: string) {
  return status.value?.steps.find((s) => s.key === key)?.hint ?? '';
}
</script>

<template>
  <div class="mx-auto max-w-3xl p-4 md:p-8">
    <!-- 标题 + 进度 -->
    <div class="mb-6">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-xl font-semibold text-ink-900">开始使用 · 发出第一封信</h1>
          <p class="mt-1 text-sm text-ink-500">
            大白话版：Henna Mail 负责收信和管地址，<b>信是借 Resend / Brevo 这类发信商送出去的</b>。
            下面四步走完就能正常收发。
          </p>
        </div>
        <div class="shrink-0 rounded-xl bg-henna-500/10 px-3 py-2 text-center">
          <div class="text-lg font-semibold text-henna-600">{{ status?.completed ?? 0 }}/{{ status?.total ?? 4 }}</div>
          <div class="text-[10px] text-ink-500">已完成</div>
        </div>
      </div>
      <div class="mt-4 h-2 overflow-hidden rounded-full bg-sand-100">
        <div class="h-full rounded-full bg-henna-500/100 transition-all duration-500" :style="{ width: percent + '%' }"></div>
      </div>
    </div>

    <div v-if="loading" class="card p-8 text-center text-sm text-ink-500">正在检查配置…</div>

    <template v-else-if="status">
      <!-- ① 邮箱地址 -->
      <section class="card mb-4 p-5">
        <div class="flex items-start gap-3">
          <div
            class="grid h-7 w-7 shrink-0 place-items-center rounded-full text-xs font-semibold" style="color: var(--brand-on, #fff)"
            :class="stepDone('address') ? 'bg-henna-500/100' : 'bg-sand-200 text-ink-500'"
          >
            {{ stepDone('address') ? '✓' : '1' }}
          </div>
          <div class="min-w-0 flex-1">
            <h2 class="text-sm font-semibold text-ink-900">有一个自己的邮箱地址</h2>
            <p class="mt-1 text-xs leading-relaxed text-ink-500">{{ stepHint('address') }}</p>
            <p class="mt-1 text-xs text-ink-500">它就是别人看到的「发件人」，也是别人回信时的收件地址。</p>
            <div class="mt-3 flex flex-wrap gap-2">
              <button v-if="isAdmin" class="btn-ghost !py-1.5 text-xs" @click="go('/mail?tab=addresses')">去创建 / 查看地址</button>
              <span v-else class="chip chip-warn">没有地址？找管理员给你开一个</span>
            </div>
          </div>
        </div>
      </section>

      <!-- ② 发信服务商 -->
      <section class="card mb-4 p-5">
        <div class="flex items-start gap-3">
          <div
            class="grid h-7 w-7 shrink-0 place-items-center rounded-full text-xs font-semibold" style="color: var(--brand-on, #fff)"
            :class="stepDone('provider') ? 'bg-henna-500/100' : 'bg-sand-200 text-ink-500'"
          >
            {{ stepDone('provider') ? '✓' : '2' }}
          </div>
          <div class="min-w-0 flex-1">
            <h2 class="text-sm font-semibold text-ink-900">接上发信服务商</h2>
            <p class="mt-1 text-xs leading-relaxed text-ink-500">{{ stepHint('provider') }}</p>

            <div v-if="status.onlySelfTest" class="mt-3 rounded-lg bg-clay-500/10 p-3 text-xs text-clay-400">
              ⚠️ 现在只有「自测通道（noop）」—— 它只记录日志，<b>不会真的把信送出去</b>。
              所以你会觉得「能发但对方收不到」。加一个真实服务商就好了。
            </div>

            <div v-if="!stepDone('provider') && isAdmin" class="mt-3 grid gap-3 md:grid-cols-2">
              <div v-for="g in guide" :key="g.name" class="rounded-xl border border-sand-200 p-3">
                <div class="text-sm font-semibold text-ink-900">{{ g.name }}</div>
                <p class="mt-1 text-[11px] leading-relaxed text-ink-500">{{ g.desc }}</p>
                <div class="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                  <a :href="g.signup" target="_blank" rel="noopener" class="text-henna-600 hover:underline">注册 ↗</a>
                  <a :href="g.key" target="_blank" rel="noopener" class="text-henna-600 hover:underline">拿 API Key ↗</a>
                  <a :href="g.domain" target="_blank" rel="noopener" class="text-henna-600 hover:underline">验证域名 ↗</a>
                </div>
              </div>
            </div>
            <p v-if="!isAdmin" class="mt-2 text-xs text-ink-500">
              这一步要管理员来做。你可以先把下面几步看完，然后找管理员接一下服务商。
            </p>

            <div class="mt-3 flex flex-wrap items-center gap-2">
              <button v-if="isAdmin" class="btn-primary !py-1.5 text-xs" @click="go('/manage?tab=providers')">
                去添加服务商
              </button>
              <span v-if="stepDone('provider')" class="chip chip-ok">已接入 {{ status.realProviderCount }} 个真实通道</span>
            </div>
            <p class="mt-2 text-[11px] text-ink-500">
              添加时在「类型」里选 Resend 或 Brevo，把 API Key 粘进去保存即可。配多个也没问题，主通道挂了会自动换备用。
            </p>
          </div>
        </div>
      </section>

      <!-- ③ 验证域名 -->
      <section class="card mb-4 p-5">
        <div class="flex items-start gap-3">
          <div
            class="grid h-7 w-7 shrink-0 place-items-center rounded-full text-xs font-semibold" style="color: var(--brand-on, #fff)"
            :class="stepDone('domain') ? 'bg-henna-500/100' : 'bg-sand-200 text-ink-500'"
          >
            {{ stepDone('domain') ? '✓' : '3' }}
          </div>
          <div class="min-w-0 flex-1">
            <h2 class="text-sm font-semibold text-ink-900">验证发件域名（不然容易进垃圾箱）</h2>
            <p class="mt-1 text-xs leading-relaxed text-ink-500">{{ stepHint('domain') }}</p>
            <p class="mt-2 text-xs text-ink-500">
              在发信商后台添加你的域名，它会给你几条 DNS 记录（<code>SPF</code> / <code>DKIM</code> / <code>DMARC</code>），
              照抄到域名 DNS 里等生效。这一步不做，对方邮箱大概率把你的信判成垃圾邮件。
            </p>
            <div v-if="status.deliverability.localDomain" class="mt-2 rounded-lg bg-sand-100 p-2.5 text-[11px] text-ink-600">
              检测到的发件域名：<b>{{ status.deliverability.fromDomain }}</b>。
              它现在是本地托管域名，收信走 Cloudflare，但<b>发信仍要在发信商那边单独验证</b>，两件事别混。
            </div>
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <button
                v-if="isAdmin && !stepDone('domain')"
                class="btn-ghost !py-1.5 text-xs"
                :disabled="busy"
                @click="markDomainVerified"
              >
                我已在后台验证并生效 ✓
              </button>
              <span v-if="stepDone('domain')" class="chip chip-ok">已标记完成</span>
              <span v-if="!isAdmin && !stepDone('domain')" class="text-[11px] text-ink-500">由管理员确认</span>
            </div>
          </div>
        </div>
      </section>

      <!-- ④ 发第一封信 -->
      <section class="card mb-4 p-5">
        <div class="flex items-start gap-3">
          <div
            class="grid h-7 w-7 shrink-0 place-items-center rounded-full text-xs font-semibold" style="color: var(--brand-on, #fff)"
            :class="stepDone('send') ? 'bg-henna-500/100' : 'bg-sand-200 text-ink-500'"
          >
            {{ stepDone('send') ? '✓' : '4' }}
          </div>
          <div class="min-w-0 flex-1">
            <h2 class="text-sm font-semibold text-ink-900">发出第一封信</h2>
            <p class="mt-1 text-xs leading-relaxed text-ink-500">{{ stepHint('send') }}</p>

            <div v-if="status.recentContacts.length" class="mt-3">
              <div class="mb-1.5 text-[11px] font-medium text-ink-600">最近联系过（点一下直接填）</div>
              <div class="flex flex-wrap gap-1.5">
                <button
                  v-for="c in status.recentContacts.slice(0, 6)"
                  :key="c.email"
                  class="rounded-full border border-sand-200 px-2.5 py-1 text-[11px] text-ink-600 hover:border-henna-400 hover:text-henna-600"
                  @click="testTo = c.email"
                >
                  {{ c.email }}
                </button>
              </div>
            </div>

            <div class="mt-3 flex flex-wrap gap-2">
              <input v-model="testTo" class="input min-w-0 flex-1" placeholder="收件人完整邮箱，例如 friend@gmail.com" />
              <button class="btn-primary shrink-0" :disabled="busy" @click="sendTest">
                {{ busy ? '发送中…' : '发测试信' }}
              </button>
            </div>
            <p class="mt-1.5 text-[11px] text-ink-500">
              不知道发给谁？填自己的另一个邮箱（QQ / Gmail 都行），或者上面「最近联系过」里挑一个。
            </p>
            <div v-if="testResult" class="mt-3 rounded-lg p-3 text-xs" :class="testResult.ok ? 'bg-henna-500/10 text-henna-300' : 'bg-clay-500/10 text-clay-400'">
              {{ testResult.text }}
            </div>
            <div class="mt-3">
              <button class="btn-ghost !py-1.5 text-xs" @click="go('/compose')">去写信页写正式邮件 →</button>
            </div>
          </div>
        </div>
      </section>

      <!-- 送达率 FAQ -->
      <details class="card p-5">
        <summary class="cursor-pointer text-sm font-semibold text-ink-900">为什么我发的信都进垃圾箱？</summary>
        <div class="mt-3 space-y-2">
          <p v-for="(h, i) in status.deliverability.hints" :key="i" class="flex gap-2 text-xs leading-relaxed text-ink-600">
            <span class="text-henna-500">{{ i + 1 }}.</span><span>{{ h }}</span>
          </p>
          <p class="mt-3 border-t border-sand-200 pt-3 text-[11px] text-ink-500">
            最常见的两种：① 域名没在发信商后台验证 / DNS 记录还没生效；
            ② 用了不属于自己的发件人地址。这两种都不是 Henna Mail 的 bug，改完再发一封测试信就能验证。
          </p>
        </div>
      </details>
    </template>

    <div v-else class="card p-8 text-center text-sm text-ink-500">
      状态读取失败，刷新页面再试；不影响收信和发信功能。
    </div>
  </div>
</template>
