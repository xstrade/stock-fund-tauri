<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { WatchStopHandle } from 'vue'
import { PhArrowLeft } from '@phosphor-icons/vue'
import { createStockChart, toChartData } from './hqStockChart'
import { demo, loadHistory } from './market'
import type { ChartPeriod, QuoteMetrics, Stock } from './market'
import { isUSMarket } from './stockMarkets'

const props = withDefaults(defineProps<{
  stock: Stock
  initialPeriod?: ChartPeriod
}>(), { initialPeriod: '1d' })
defineEmits<{ close: [] }>()
const period = ref(props.initialPeriod)
const periods: [ChartPeriod, string][] = [
  ['intraday', '分时'], ['5min', '5 分'], ['15min', '15 分'], ['30min', '30 分'], ['60min', '60 分'],
  ['1d', '日 K'], ['1w', '周 K'], ['1m', '月 K'],
]
const surface = ref<HTMLDivElement | null>(null)
const status = ref('')
const market = computed(() => String(props.stock.info_market))
const mainland = computed(() => market.value === '0' || market.value === '1')
const currencyUnit = computed(() => mainland.value ? '元' : market.value === '116' ? '港元' : isUSMarket(market.value) ? '美元' : '')
const volumeUnit = computed(() => mainland.value ? '手' : '股')
type MetricKind = 'price' | 'amount' | 'volume' | '%'
const detailFields: [label: string, key: keyof QuoteMetrics, kind?: MetricKind][] = [
  ['今开', 'open', 'price'], ['昨收', 'previousClose', 'price'],
  ['最高', 'high', 'price'], ['最低', 'low', 'price'],
  ['成交量', 'volume', 'volume'], ['成交额', 'amount', 'amount'],
  ['换手率', 'turnover', '%'], ['振幅', 'amplitude', '%'],
  ['量比', 'volumeRatio'], ['市盈率(TTM)', 'pe'],
  ['市净率', 'pb'], ['总市值', 'marketCap', 'amount'],
]

function formatMetric(value: number | null | undefined, kind?: MetricKind) {
  if (value == null || !Number.isFinite(value)) return '—'
  if (kind === 'price') {
    const digits = market.value === '116' || (mainland.value && String(props.stock.stock_type ?? '').includes('ETF')) ? 3 : 2
    return value.toFixed(digits)
  }
  if (kind === 'amount' || kind === 'volume') {
    const unit = kind === 'amount' ? currencyUnit.value : volumeUnit.value
    if (Math.abs(value) >= 100000000) return `${(value / 100000000).toFixed(2)}亿${unit}`
    if (Math.abs(value) >= 10000) return `${(value / 10000).toFixed(2)}万${unit}`
    return `${value.toLocaleString('zh-CN')}${unit}`
  }
  return `${value.toFixed(2)}${kind ?? ''}`
}

let stop: WatchStopHandle | undefined

onMounted(() => {
  stop = watch(() => [props.stock.info_code, props.stock.info_market, period.value], (_, _previous, onCleanup) => {
    const controller = new AbortController()
    const stock = props.stock
    const selectedPeriod = period.value
    let chart: ReturnType<typeof createStockChart> | undefined
    let lastData: string | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    onCleanup(() => {
      controller.abort()
      clearTimeout(timer)
      chart?.destroy()
    })

    status.value = '正在加载历史行情'
    async function refresh() {
      try {
        const rows = await loadHistory(stock, selectedPeriod, controller.signal)
        const host = surface.value
        if (controller.signal.aborted || !host) return
        const data = toChartData(stock, selectedPeriod, rows)
        if (data) {
          const snapshot = JSON.stringify(data)
          if (snapshot !== lastData) {
            chart ??= createStockChart(host, selectedPeriod)
            if (chart.render(data)) lastData = snapshot
          }
        } else {
          chart?.destroy()
          chart = undefined
          lastData = undefined
        }
        status.value = data ? '' : '暂无历史行情'
      } catch (error) {
        if (!controller.signal.aborted) status.value = error instanceof Error ? error.message : String(error)
      } finally {
        if (!demo && !controller.signal.aborted) timer = setTimeout(refresh, 30000)
      }
    }
    refresh()
  }, { immediate: true })
})

onUnmounted(() => stop?.())
</script>

<template>
  <section class="chart panel-enter">
    <div class="chart-heading">
      <div class="chart-title">
        <h1 :title="stock.info_name">{{ stock.info_name }}</h1>
        <small>{{ stock.info_code }}</small>
      </div>
      <button class="chart-back" type="button" @click="$emit('close')"><PhArrowLeft :size="15" aria-hidden="true" />返回自选</button>
    </div>
    <div class="chart-metrics">
      <dl v-if="stock.metrics">
        <div v-for="[label, key, kind] in detailFields" :key="key">
          <dt>{{ label }}</dt>
          <dd>{{ formatMetric(stock.metrics[key], kind) }}</dd>
        </div>
      </dl>
      <p v-else>暂无行情资料</p>
    </div>
    <div class="periods" role="group" aria-label="图表周期">
      <button v-for="[value, label] in periods" :key="value" type="button" :aria-pressed="period === value" @click="period = value">{{ label }}</button>
    </div>
    <p v-if="status" class="chart-status" role="status">{{ status }}</p>
    <div class="chart-surface"><div ref="surface" class="chart-canvas"></div></div>
  </section>
</template>

<style scoped>
.chart {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  gap: 8px;
  padding: 8px 10px 10px;
  animation: panel-in .28s cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes panel-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
.chart-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.chart-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.chart-heading h1 {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chart-title small {
  flex: none;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
}
.chart-back {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  background: var(--accent-soft);
  border-color: transparent;
  border-radius: 8px;
  padding: 4px 9px;
}
.chart-back:enabled:hover {
  background: rgba(31, 95, 139, 0.16);
  border-color: transparent;
}
.chart-metrics {
  padding: 8px 10px;
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: transparent;
}
.chart-metrics dl {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px 6px;
  margin: 0;
}
.chart-metrics dd { margin: 1px 0 0; color: var(--ink); font-weight: 600; overflow-wrap: anywhere; }
@media (max-width: 339px) {
  .chart-metrics dl { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (min-width: 480px) {
  .chart-metrics dl { grid-template-columns: repeat(6, minmax(0, 1fr)); }
}
.periods {
  display: flex;
  gap: 3px;
  padding: 3px;
  border-radius: 10px;
  background: transparent;
  border: 1px solid var(--line);
  box-shadow: var(--shadow-sm);
}
.periods button {
  flex: 1;
  min-width: 0;
  padding: 5px 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.periods button[aria-pressed=false]:enabled:hover {
  background: rgba(31, 95, 139, 0.06);
  border-color: transparent;
}
.periods button[aria-pressed=true] {
  background: color-mix(in srgb, var(--accent-soft) var(--market-background-opacity), transparent);
  color: var(--accent-deep);
  font-weight: 650;
}
.chart-status {
  padding: 6px 9px;
  color: var(--accent-deep);
  background: color-mix(in srgb, var(--accent-soft) var(--market-background-opacity), transparent);
  border: 1px solid rgba(31, 95, 139, 0.12);
  border-radius: 8px;
}
.chart-surface {
  flex: 1;
  position: relative;
  min-height: 210px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  background: transparent;
  box-shadow: var(--shadow-sm);
}
.chart-canvas { position: absolute; inset: 0; }
@media (max-height: 350px) {
  .chart { gap: 5px; padding-block: 5px; }
  .chart-heading h1 { font-size: 14px; }
  .chart-metrics { padding-block: 6px; line-height: 1.25; }
  .chart-metrics dl { row-gap: 4px; }
  .periods { padding: 2px; }
  .periods button { padding-block: 2px; }
  .chart-surface { min-height: 150px; }
}
</style>
