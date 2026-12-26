<script setup lang="ts">
/**
 * 顶部 HUD 状态条 —— 科技外观的「仪表盘」。
 *
 * 只在 ui_style=tech 时出现；信息都是前端已有的真实状态
 * （在线状态、托管域名、当前时间），不额外发请求、不编造指标。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { store } from '../store';

const now = ref(new Date());
let timer: number | undefined;
onMounted(() => {
  timer = window.setInterval(() => (now.value = new Date()), 1000);
});
onUnmounted(() => window.clearInterval(timer));

const clock = computed(() => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(now.value.getHours())}:${p(now.value.getMinutes())}:${p(now.value.getSeconds())}`;
});
const date = computed(() => {
  const d = now.value;
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
});
const domains = computed(() => store.config?.domains ?? []);
const appName = computed(() => store.config?.appName ?? 'Henna Mail');
const style = computed(() => store.config?.settings?.ui_style ?? 'tech');
</script>

<template>
  <div v-if="style === 'tech'" class="tech-hud scan-line">
    <div class="flex min-w-0 items-center gap-3">
      <span class="status-dot"></span>
      <span class="eyebrow !text-henna-300">SYS.ONLINE</span>
      <span class="hidden text-[10px] text-ink-500 sm:inline">/</span>
      <span class="hidden truncate font-mono text-[10px] uppercase tracking-widest text-ink-500 sm:inline">
        {{ appName }} · EDGE NODE
      </span>
    </div>

    <div class="hidden min-w-0 items-center gap-2 md:flex">
      <span class="eyebrow">ROUTING</span>
      <span v-for="d in domains.slice(0, 3)" :key="d" class="chip-plain !normal-case">{{ d }}</span>
      <span v-if="domains.length > 3" class="font-mono text-[10px] text-ink-500">+{{ domains.length - 3 }}</span>
      <span v-if="!domains.length" class="font-mono text-[10px] text-ink-500">NO DOMAIN</span>
    </div>

    <div class="flex shrink-0 items-center gap-3">
      <span class="hidden font-mono text-[10px] text-ink-500 sm:inline">{{ date }}</span>
      <span class="mono-num text-[11px] text-henna-300">{{ clock }}</span>
      <span class="hidden items-center gap-1 font-mono text-[10px] text-ink-500 md:flex">
        <span class="inline-block h-1 w-1 rounded-full bg-henna-500"></span>CF·WORKERS
      </span>
    </div>
  </div>
</template>
