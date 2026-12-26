<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { api, type MailDetail, type MailItem } from '../api';
import { fmtSize, fmtTime, toast } from '../store';
import { useRouter } from 'vue-router';
import { pickBody } from '../lib/mailbody';

const router = useRouter();

const box = ref<'in' | 'out' | 'draft' | 'spam'>('in');
const starOnly = ref(false);
const items = ref<MailItem[]>([]);
const detail = ref<MailDetail | null>(null);
const q = ref('');
const loading = ref(false);
const loadingMore = ref(false);
const meta = ref({ total: 0, hiddenSpam: 0, dropped: 0 });
const PAGE = 100;

/** 列表与计数必须用同一组参数，否则「共 N 封」会对不上 */
function queryString(extra: Record<string, string> = {}) {
  const qs = new URLSearchParams({ box: box.value, q: q.value, ...extra });
  if (starOnly.value) qs.set('star', '1');
  return qs.toString();
}

async function load() {
  loading.value = true;
  try {
    const [list, m] = await Promise.all([
      api.get<MailItem[]>(`/message?${queryString({ limit: String(PAGE) })}`),
      api.get<{ total: number; hiddenSpam: number; dropped: number }>(`/message/meta?${queryString()}`).catch(() => ({ total: 0, hiddenSpam: 0, dropped: 0 })),
    ]);
    items.value = list;
    meta.value = m;
    detail.value = null;
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    loading.value = false;
  }
}

/** 加载更旧的邮件；第 51 封之后不再凭空消失 */
async function loadMore() {
  loadingMore.value = true;
  try {
    const more = await api.get<MailItem[]>(
      `/message?${queryString({ limit: String(PAGE), offset: String(items.value.length) })}`,
    );
    const seen = new Set(items.value.map((m) => m.id));
    items.value.push(...more.filter((m) => !seen.has(m.id)));
    toast(`又加载了 ${more.length} 封`, 'ok');
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    loadingMore.value = false;
  }
}

const hasMore = () => items.value.length < meta.value.total;

async function open(id: number) {
  if (box.value === 'draft') {
    const d = await api.get<MailDetail>(`/message/${id}`);
    router.push({
      path: '/compose',
      query: { draft: String(id), to: d.to_addr, subject: d.subject ?? '', body: d.html_body ?? d.text_body ?? '' },
    });
    return;
  }
  try {
    detail.value = await api.get<MailDetail>(`/message/${id}`);
    const it = items.value.find((i) => i.id === id);
    if (it) it.is_read = 1;
  } catch (e) {
    toast((e as Error).message, 'err');
  }
}

async function remove(id: number) {
  if (!confirm('确认删除该邮件？')) return;
  await api.del(`/message/${id}`);
  detail.value = null;
  toast('已删除');
  await load();
}

async function star() {
  if (!detail.value) return;
  const next = detail.value.is_star ? 0 : 1;
  await api.post(`/message/${detail.value.id}/star`, { star: next });
  detail.value.is_star = next;
}

/** 手动纠正 AI 判定：不是垃圾 / 标记为垃圾 */
async function markSpam(next: number) {
  if (!detail.value) return;
  await api.post(`/message/${detail.value.id}/spam`, { spam: next });
  detail.value.is_spam = next;
  detail.value.spam_source = 'user';
  detail.value.spam_reason = next ? '手动标记为垃圾' : '手动纠正为正常';
  toast(next ? '已标记为垃圾邮件' : '已标记为正常邮件');
  await load();
}

const sourceLabel: Record<string, string> = {
  ai: 'Workers AI',
  heuristic: '启发式规则',
  user: '手动标记',
  off: '未启用',
};

const body = computed(() => (detail.value ? pickBody(detail.value) : { kind: 'empty' as const, content: '' }));

/** 有服务商事件 ID 且 0 B → 正文只是还没拉回来，不是发件方没给 */
const canRefetch = computed(
  () => !!detail.value?.external_id && (detail.value?.size ?? 0) === 0 && detail.value?.direction === 'in',
);
const refetching = ref(false);
async function refetch() {
  if (!detail.value) return;
  refetching.value = true;
  try {
    const r = await api.post<{ size: number; note: string }>(`/inbound/refetch/${detail.value.id}`, {});
    toast(`正文已补回（${r.size} B）`, 'ok');
    detail.value = await api.get<MailDetail>(`/message/${detail.value.id}`);
    await load();
  } catch (e) {
    toast((e as Error).message, 'err');
  } finally {
    refetching.value = false;
  }
}

const emptyText = computed(() => {
  if (starOnly.value) return '还没有星标邮件';
  if (box.value === 'draft') return '没有任何草稿';
  if (box.value === 'out') return '还没有发送记录';
  if (box.value === 'spam') return '垃圾箱是空的';
  return '暂无邮件。开启 Cloudflare Email Routing 后即可收信。';
});

watch([box, starOnly], load);
onMounted(load);
</script>

<template>
  <div class="flex h-full">
    <!-- 列表 -->
    <section class="flex w-full flex-col md:w-[380px] md:shrink-0 md:border-r md:border-sand-200">
      <div class="flex items-center gap-2 border-b border-sand-200 bg-[var(--ui-panel)] px-4 py-3">
        <div class="flex gap-1 rounded-lg bg-sand-100 p-1">
          <button
            class="rounded-md px-3 py-1 text-xs font-medium"
            :class="box === 'in' ? 'bg-[var(--ui-panel)] text-ink-900 shadow-sm' : 'text-ink-500'"
            @click="box = 'in'"
          >
            收件箱
          </button>
          <button
            class="rounded-md px-3 py-1 text-xs font-medium"
            :class="box === 'out' ? 'bg-[var(--ui-panel)] text-ink-900 shadow-sm' : 'text-ink-500'"
            @click="box = 'out'"
          >
            已发送
          </button>
          <button
            class="rounded-md px-3 py-1 text-xs font-medium"
            :class="box === 'draft' ? 'bg-[var(--ui-panel)] text-ink-900 shadow-sm' : 'text-ink-500'"
            @click="box = 'draft'"
          >
            草稿箱
          </button>
          <button
            class="rounded-md px-3 py-1 text-xs font-medium"
            :class="box === 'spam' ? 'bg-[var(--ui-panel)] text-ink-900 shadow-sm' : 'text-ink-500'"
            title="Workers AI 判定的垃圾邮件"
            @click="box = 'spam'"
          >
            垃圾箱
          </button>
        </div>
        <button
          class="shrink-0 rounded-md border px-2.5 py-1 text-xs font-medium transition"
          :class="starOnly ? 'border-clay-400 bg-clay-500/100/10 text-clay-600' : 'border-sand-200 text-ink-500'"
          @click="starOnly = !starOnly"
        >
          ★ 星标
        </button>
        <input v-model="q" class="input !py-1.5 text-xs" placeholder="搜索主题 / 地址" @keyup.enter="load" />
      </div>

      <!-- 让「被隐藏」和「被丢弃」可见，别让人以为信凭空消失了 -->
      <div v-if="box === 'in' && (meta.hiddenSpam || meta.dropped)" class="border-b border-sand-200 bg-[var(--ui-panel-2)] px-4 py-2 text-[11px] leading-relaxed text-ink-500">
        <div v-if="meta.hiddenSpam">
          <span class="status-dot mr-1.5"></span>
          {{ meta.hiddenSpam }} 封被判为垃圾邮件，已从收件箱隐藏 ·
          <button class="text-henna-600 underline" @click="box = 'spam'">去垃圾箱看看</button>
        </div>
        <div v-if="meta.dropped" class="mt-0.5">
          ⚠ 近 7 天有 {{ meta.dropped }} 封因「收件地址未登记」未投递 ·
          <RouterLink to="/manage?tab=inbound" class="text-henna-600 underline">查看入站日志</RouterLink>
        </div>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <div v-if="!items.length && !loading" class="p-8 text-center">
          <svg viewBox="0 0 24 24" class="mx-auto h-12 w-12 text-sand-300" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M3 7h18v10H3z" /><path d="M3 7l9 6 9-6" />
          </svg>
          <p class="mt-3 text-sm text-ink-500">{{ emptyText }}</p>
        </div>
        <button
          v-for="m in items"
          :key="m.id"
          class="block w-full border-b border-sand-100 px-4 py-3 text-left transition hover:bg-sand-100"
          :class="detail?.id === m.id ? 'bg-henna-500/10' : ''"
          @click="open(m.id)"
        >
          <div class="flex items-baseline justify-between gap-2">
            <span class="truncate text-sm" :class="m.is_read ? 'font-normal text-ink-700' : 'font-semibold text-ink-900'">
              {{ box === 'in' ? m.from_name || m.from_addr : m.to_addr }}
            </span>
            <span class="shrink-0 text-[11px] text-ink-500">{{ fmtTime(m.created_at) }}</span>
          </div>
          <div class="mt-0.5 truncate text-sm text-ink-700">{{ m.subject || '(无主题)' }}</div>
          <div class="mt-1 flex items-center gap-2 text-[11px] text-ink-500">
            <span>{{ fmtSize(m.size) }}</span>
            <span v-if="m.is_star" class="text-clay-500">★ 星标</span>
            <span v-if="m.is_spam" class="chip-err">垃圾 {{ Math.round((m.spam_score ?? 0) * 100) }}%</span>
            <span v-if="!m.is_read" class="chip-warn">未读</span>
          </div>
        </button>
        <div class="border-t border-sand-200 px-4 py-3 text-center text-[11px] text-ink-500">
          <div class="mono-num">已显示 {{ items.length }} / {{ meta.total }} 封</div>
          <button v-if="hasMore()" class="btn-ghost mt-2 !py-1.5 text-xs" :disabled="loadingMore" @click="loadMore">
            {{ loadingMore ? '加载中…' : `加载更多（还有 ${meta.total - items.length} 封）` }}
          </button>
        </div>
      </div>
    </section>

    <!-- 详情 -->
    <section class="hidden min-w-0 flex-1 flex-col md:flex">
      <div v-if="!detail" class="grid flex-1 place-items-center text-sm text-ink-500">
        选择一封邮件查看内容
      </div>
      <template v-else>
        <div class="flex items-start justify-between gap-4 border-b border-sand-200 bg-[var(--ui-panel)] px-6 py-4">
          <div class="min-w-0">
            <h2 class="truncate text-base font-semibold text-ink-900">{{ detail.subject || '(无主题)' }}</h2>
            <p class="mt-1 text-xs text-ink-500">
              发件人 {{ detail.from_name || detail.from_addr }} &lt;{{ detail.from_addr }}&gt; · 收件人 {{ detail.to_addr }}
            </p>
          </div>
          <div class="flex shrink-0 gap-2">
            <button class="btn-ghost !px-2.5 !py-1.5 text-xs" @click="star">
              {{ detail.is_star ? '取消星标' : '星标' }}
            </button>
            <button class="btn-ghost !px-2.5 !py-1.5 text-xs" @click="markSpam(detail.is_spam ? 0 : 1)">
              {{ detail.is_spam ? '不是垃圾' : '标记垃圾' }}
            </button>
            <button class="btn-danger !px-2.5 !py-1.5 text-xs" @click="remove(detail.id)">删除</button>
          </div>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto p-6">
          <!-- Workers AI 垃圾侦测结果 -->
          <div
            v-if="detail.spam_source && detail.spam_source !== 'off'"
            class="mb-4 flex flex-wrap items-center gap-2 rounded-card border px-4 py-3 text-xs"
            :class="detail.is_spam ? 'border-henna-200 bg-henna-500/10 text-henna-300' : 'border-sand-200 bg-[var(--ui-panel)] text-ink-500'"
          >
            <span class="font-semibold">{{ detail.is_spam ? '⚠ 疑似垃圾邮件' : '✓ 已通过垃圾侦测' }}</span>
            <span class="chip-plain">{{ sourceLabel[detail.spam_source] ?? detail.spam_source }}</span>
            <span>置信度 {{ Math.round((detail.spam_score ?? 0) * 100) }}%</span>
            <span v-if="detail.spam_reason" class="text-ink-500">· {{ detail.spam_reason }}</span>
          </div>

          <div
            v-if="body.kind === 'html'"
            class="prose prose-sm max-w-none rounded-card border border-sand-200 bg-[var(--ui-panel)] p-5"
            v-html="body.content"
          ></div>
          <pre v-else-if="body.kind === 'text'" class="whitespace-pre-wrap rounded-card border border-sand-200 bg-[var(--ui-panel)] p-5 font-sans text-sm">{{ body.content }}</pre>
          <div v-else class="card p-6 text-center text-xs leading-relaxed text-ink-500">
            <template v-if="canRefetch">
              <p class="font-medium text-ink-700">正文还没拉回来</p>
              <p class="mt-1">
                Resend 的 <code>email.received</code> 只给元数据，正文要另调 API。
                当时没配 API Key 或回拉失败，就存成了 0 B 的空壳信。
              </p>
              <button class="btn-primary mt-3" :disabled="refetching" @click="refetch">
                {{ refetching ? '拉取中…' : '重新拉取正文' }}
              </button>
              <p class="mt-2">
                若提示未配置 Key，到
                <RouterLink to="/manage?tab=inbound" class="text-henna-600 underline">收信通道</RouterLink>
                填写后，也可点「立即拉取」一次补全全部。
              </p>
            </template>
            <template v-else>
              这封邮件没有可显示的正文（发件方只给了空壳 HTML 或空正文）。<br />
              主题、发件人和附件仍然完整；可在
              <RouterLink to="/manage?tab=inbound" class="text-henna-600 underline">入站日志</RouterLink>
              里查到它的投递记录。
            </template>
          </div>

          <div v-if="detail.attachments?.length" class="mt-4 card p-4">
            <div class="mb-2 text-xs font-semibold text-ink-500">附件 {{ detail.attachments.length }}</div>
            <a
              v-for="a in detail.attachments"
              :key="a.id"
              :href="`/api/message/attachment/${a.id}`"
              target="_blank"
              class="mr-2 inline-block rounded-lg border border-sand-200 px-3 py-1.5 text-xs text-henna-600 hover:bg-henna-500/10"
            >
              {{ a.name }} · {{ fmtSize(a.size) }}
            </a>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>
