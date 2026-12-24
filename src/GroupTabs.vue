<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { GroupId, WatchlistGroup } from './market'

const props = defineProps<{
  groups: WatchlistGroup[]
  selected: GroupId | null
  busy: boolean
  compact: boolean
}>()
const emit = defineEmits<{ select: [id: GroupId] }>()

const tabs = ref<HTMLElement | null>(null)
const tabRow = ref<HTMLElement | null>(null)
const scrollPosition = ref(0)
const scrollLimit = ref(0)
const thumbWidth = ref(20)
let observer: ResizeObserver | undefined

function updateScroll() {
  const list = tabs.value
  if (!list) return
  scrollLimit.value = Math.max(0, list.scrollWidth - list.clientWidth)
  scrollPosition.value = Math.round(list.scrollLeft)
  if (scrollLimit.value) thumbWidth.value = Math.max(20, Math.round(list.clientWidth ** 2 / list.scrollWidth))
}

function scrollFromBar(event: Event) {
  const bar = event.currentTarget as HTMLInputElement
  if (tabs.value) tabs.value.scrollLeft = bar.valueAsNumber
  updateScroll()
}

function revealSelected() {
  const list = tabs.value
  const active = list?.querySelector<HTMLElement>('.active')
  if (!list || !active) return
  if (active.offsetLeft < list.scrollLeft) list.scrollLeft = active.offsetLeft
  else if (active.offsetLeft + active.offsetWidth > list.scrollLeft + list.clientWidth) {
    list.scrollLeft = active.offsetLeft + active.offsetWidth - list.clientWidth
  }
}

onMounted(() => {
  observer = new ResizeObserver(updateScroll)
  if (tabs.value) observer.observe(tabs.value)
  if (tabRow.value) observer.observe(tabRow.value)
  revealSelected()
  updateScroll()
})
onUnmounted(() => observer?.disconnect())

watch([
  () => props.selected,
  () => props.groups.find(group => group.group_id === props.selected)?.group_name,
], async () => {
  await nextTick()
  revealSelected()
  updateScroll()
})
</script>

<template>
  <div class="group-strip" :class="{ 'compact-strip': compact }">
    <nav ref="tabs" class="group-tabs" aria-label="分组" @scroll.passive="updateScroll">
      <div ref="tabRow" class="group-tab-row">
        <button v-for="item in groups" :key="item.group_id" type="button" :class="{ active: item.group_id === selected }"
          :aria-current="item.group_id === selected ? 'page' : undefined" :disabled="busy" :title="item.group_name"
          @click="emit('select', item.group_id)">{{ item.group_name }}</button>
      </div>
    </nav>
    <input v-if="scrollLimit > 0" class="group-scrollbar" type="range" aria-label="横向滚动分组" tabindex="-1"
      min="0" :max="scrollLimit" :value="scrollPosition" :style="{ '--thumb-width': `${thumbWidth}px` }"
      @input="scrollFromBar">
  </div>
</template>

<style scoped>
.group-strip { position: relative; flex: 1; min-width: 0; --thumb-color: #d1d1d1; }
.compact-strip { --thumb-color: #454545; }
.group-tabs { position: relative; overflow-x: auto; scrollbar-width: none; }
.group-tabs::-webkit-scrollbar { display: none; }
.group-tab-row { display: flex; width: max-content; }
.group-tabs button {
  position: relative;
  flex: none;
  max-width: 14em;
  overflow: hidden;
  border: 0;
  padding: 7px 10px;
  background: transparent;
  color: var(--muted);
  text-overflow: ellipsis;
}
.group-tabs button.active { color: var(--accent); font-weight: 700; }
.compact-strip .group-tabs button { padding: 4px 8px; color: rgb(255 255 255 / 65%); font-size: 11px; }
.compact-strip .group-tabs button:enabled:hover { background: rgb(255 255 255 / 7%); }
.compact-strip .group-tabs button.active { color: var(--compact-text); }
.compact-strip .group-tabs button.active::after {
  position: absolute;
  inset: auto calc(50% - 6px) 3px;
  height: 1px;
  background: color-mix(in srgb, currentColor var(--market-text-opacity), transparent);
  content: '';
}
.group-scrollbar {
  position: absolute;
  z-index: 1;
  inset: auto 0 0;
  width: 100%;
  height: 7px;
  appearance: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  opacity: 0;
  pointer-events: none;
  cursor: default;
}
.group-strip:hover .group-scrollbar, .group-scrollbar:active { opacity: 1; pointer-events: auto; }
.group-scrollbar::-webkit-slider-runnable-track { height: 7px; background: transparent; }
.group-scrollbar::-webkit-slider-thumb {
  width: var(--thumb-width);
  height: 3px;
  appearance: none;
  margin-top: 4px;
  border: 0;
  border-radius: 2px;
  background: var(--thumb-color);
}
</style>
