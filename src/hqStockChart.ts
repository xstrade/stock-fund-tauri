import hqchart from 'hqchart/lib/umychart.vue.js'
import { isMinutePeriod } from './chartSources'
import type { ChartPeriod, HistoryPoint, Stock } from './market'
import { isUSMarket } from './stockMarkets'

interface MinuteQuote {
  date: number
  time: number
  price: number | null
  open?: number
  high?: number
  low?: number
  vol: number | null
  avprice?: number | null
}

interface MinuteStock {
  symbol: string
  name: string
  date: number
  yclose: number | null
  minute: MinuteQuote[]
}

interface MinuteData {
  code: 0
  stock: [MinuteStock]
}

type KLineRow = [
  date: number, previousClose: number | null, open: number, high: number,
  low: number, close: number, volume: number | null, amount: null, time?: number,
]

interface KLineData {
  code: 0
  symbol: string
  name: string
  ver: 2
  data: KLineRow[]
}

type ChartData = MinuteData | KLineData

interface ChartFrame<T> {
  SubFrame: [{ Frame: T }, ...unknown[]]
}

interface ChartRequest {
  Name: string
  PreventDefault: boolean
  Self: {
    Frame: ChartFrame<{ YSplitOperator: { FixedYMaxMin?: { Min: number; Max: number } } }>
  }
}

interface ChartOptions {
  Type: '分钟走势图' | '历史K线图'
  Symbol: string
  NetworkFilter(
    request: ChartRequest,
    callback: (data: ChartData | { code: 0; stock: [] }) => void,
  ): void
  [key: string]: unknown
}

interface ChartBorder {
  Left: number
  Right: number
  Top: number
  Bottom: number
}

interface ChartInstance {
  ChartDestroy(): void
  SetOption(options: ChartOptions): void
  OnSize(options?: { XYSplit: boolean }): void
  ReloadResource(options: { Border: ChartBorder }): void
  JSChartContainer: {
    UIElement: HTMLCanvasElement
    OnWheel(event: Pick<WheelEvent, 'clientX' | 'clientY' | 'ctrlKey' | 'deltaY' | 'preventDefault'>): void
    IsOnTouch: boolean
    IsPauseUpdateByKeyboard(): boolean
    GetKData(): { DataOffset: number; Data: { Date: number; Time?: number }[] } | null
    Frame: ChartFrame<{ XPointCount: number }>
    CustomShow?: { Date: number; Time?: number; PageSize: number }
    TitlePaint: { IsShowDateTime: boolean }[]
  }
}

export interface HQChartApi {
  GetMinuteTimeStringData(): { GetTimeData(symbol: string): number[] }
  SetStyle(style: {
    DisableLogo: boolean
    DefaultTextFont: string
    TitleFont: string
    FrameSplitTextFont: string
    CorssCursorTextFont: string
    KLine: { MaxMin: { Font: string } }
  }): void
  Init(host: HTMLElement): ChartInstance
}

const klinePeriods = { '1d': 0, '1w': 1, '1m': 2, '5min': 5, '15min': 6, '30min': 7, '60min': 8 }
const exchanges: Partial<Record<string, string>> = { 0: 'sz', 1: 'sh', 116: 'hk' }
const [chinaTime, newYorkTime] = ['Asia/Shanghai', 'America/New_York'].map((timeZone) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }))

function positivePrice(value: number | null | undefined) {
  return value != null && Number.isFinite(value) && value > 0 ? value : null
}

function chartDateTime(clock: Intl.DateTimeFormat, timestamp: number) {
  const parts = Object.fromEntries(clock.formatToParts(timestamp * 1000).map(({ type, value }) => [type, value]))
  return { date: Number(parts.year + parts.month + parts.day), time: Number(parts.hour + parts.minute) }
}

export function toChartData(stock: Stock, period: ChartPeriod, rows: HistoryPoint[]): ChartData | null {
  if (!Array.isArray(rows) || rows.some((row, index) =>
    ![row.time, row.open, row.high, row.low, row.close].every(Number.isFinite) ||
    Math.abs(row.time) > 8640000000000 ||
    (row.volume != null && (!Number.isFinite(row.volume) || row.volume < 0)) ||
    (row.volumeShares != null && (!Number.isFinite(row.volumeShares) || row.volumeShares < 0)) ||
    row.high < Math.max(row.open, row.close) ||
    row.low > Math.min(row.open, row.close) ||
    (index > 0 && row.time <= rows[index - 1].time))) {
    throw new Error('历史行情格式错误')
  }
  if (!rows.length) return null

  const code = String(stock.info_code)
  const market = String(stock.info_market)
  const beijing = market === '0' && /^(?:[48]|92)/.test(code)
  const american = isUSMarket(market)
  const clock = american ? newYorkTime : chinaTime
  const exchange = american ? 'usa' : beijing ? 'bj' : exchanges[market]
  const symbol = exchange ? `${code}.${exchange}` : code
  // The mainland providers supply volume in lots. HQChart takes share counts.
  const lotSize = market === '0' || market === '1' ? 100 : 1
  const volume = (row: HistoryPoint) => row.volumeShares ?? (row.volume == null ? null : row.volume * lotSize)

  if (period === 'intraday') {
    if (!exchange) throw new Error('该市场暂不支持分时图')
    const minute = rows.map((row) => ({
      ...chartDateTime(clock, row.time),
      price: row.close, open: row.open, high: row.high, low: row.low,
      vol: volume(row), avprice: positivePrice(row.averagePrice),
    }))
    const session = american ? minute.filter((row) => row.time >= 930 && row.time <= 1600) : minute
    const last = session[session.length - 1]
    if (!last) throw new Error('暂无交易时段内的分时行情')
    return { code: 0, stock: [{
      symbol, name: code, date: last.date,
      yclose: positivePrice(rows[rows.length - 1].previousClose),
      minute: session.filter((row) => row.date === last.date),
    }] }
  }

  const minuteKline = isMinutePeriod(period)
  const data = rows.map((row, index): KLineRow => {
    const date = new Date(row.time * 1000)
    const candle: KLineRow = [
      date.getUTCFullYear() * 10000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate(),
      rows[index - 1]?.close ?? null, row.open, row.high, row.low, row.close, volume(row), null,
    ]
    if (minuteKline) {
      const local = chartDateTime(clock, row.time)
      candle[0] = local.date
      candle[8] = local.time
    }
    return candle
  })
  return { code: 0, symbol, name: code, ver: 2, data }
}

export function createStockChart(host: HTMLElement, period: ChartPeriod) {
  const { JSChart, HQChartStyle, STYLE_TYPE_ID } = hqchart
  const intraday = period === 'intraday'
  const requestName = intraday ? 'MinuteChartContainer::RequestMinuteData'
    : isMinutePeriod(period) ? 'KLineChartContainer::ReqeustHistoryMinuteData'
    : 'KLineChartContainer::RequestHistoryData'
  const border = { Left: intraday ? 48 : 55, Right: intraday ? 55 : 8, Top: 22, Bottom: 20 }
  let chart: ChartInstance | undefined
  let chartPixelRatio = window.devicePixelRatio
  let resolution: MediaQueryList | undefined
  let deliver: (() => void) | undefined
  let layout: string | undefined
  let currentData: ChartData
  let wheelDistance = 0
  let lastWheelTime = 0

  function refreshStyle() {
    // Convert fixed CSS font sizes to the canvas's backing pixels.
    chartPixelRatio = window.devicePixelRatio
    const font = (size: number) => `${size * chartPixelRatio}px 微软雅黑`
    const style = HQChartStyle.GetStyleConfig(STYLE_TYPE_ID.WHITE_ID)
    style.KLine.MaxMin.Font = font(11)
    JSChart.SetStyle({
      ...style,
      DisableLogo: true,
      DefaultTextFont: font(12),
      TitleFont: font(11),
      FrameSplitTextFont: font(12),
      CorssCursorTextFont: font(12),
    })
  }

  function handleWheel(event: WheelEvent) {
    const engine = chart?.JSChartContainer
    if (!engine || event.target !== engine.UIElement) return
    const { clientX, clientY, ctrlKey, deltaX, deltaY, timeStamp } = event
    const pixelRatio = window.devicePixelRatio
    // HQChart's own listener handles wheel deltas of at least 90 device pixels.
    if (event.defaultPrevented || Math.abs(deltaY * pixelRatio) >= 90) {
      wheelDistance = 0
      return
    }

    if (Math.abs(deltaY) <= Math.abs(deltaX)) return
    if (timeStamp - lastWheelTime > 160 || Math.sign(deltaY) !== Math.sign(wheelDistance)) {
      wheelDistance = 0
    }
    lastWheelTime = timeStamp
    wheelDistance += deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1)
    if (Math.abs(wheelDistance) < 40) return

    engine.OnWheel({
      clientX, clientY, ctrlKey,
      deltaY: Math.sign(wheelDistance) * 100 / pixelRatio,
      preventDefault: () => event.preventDefault(),
    })
    wheelDistance = 0
  }

  function destroy() {
    chart?.ChartDestroy()
    host.textContent = ''
    chart = undefined
    deliver = undefined
    wheelDistance = 0
  }

  function render(data: ChartData) {
    currentData = data
    if ('stock' in data) {
      const stock = data.stock[0]
      // HQChart addresses minute bars by their index on the exchange's time axis.
      const slots = JSChart.GetMinuteTimeStringData().GetTimeData(stock.symbol)
      const quotes = new Map(stock.minute.map((row) => [row.time, row]))
      const lastSlot = slots.reduce((found, time, index) => quotes.has(time) ? index : found, -1)
      if (lastSlot < 0) throw new Error('暂无交易时段内的分时行情')
      const minute = slots.slice(0, lastSlot + 1)
        .map((time) => quotes.get(time) ?? { date: stock.date, time, price: null, vol: null })
      currentData = { ...data, stock: [{ ...stock, minute }] }
    }
    const stock = 'stock' in currentData ? currentData.stock[0] : currentData
    const hasPreviousClose = 'yclose' in stock && stock.yclose != null
    const hasAverage = 'minute' in stock && stock.minute.every((row) => row.price == null || row.avprice != null)
    const hasVolume = 'minute' in stock ? stock.minute.some((row) => row.vol != null) : stock.data.some((row) => row[6] != null)
    const nextLayout = [hasPreviousClose, hasAverage, hasVolume].join()
    if (chart && nextLayout === layout) {
      const engine = chart.JSChartContainer
      if (engine.IsOnTouch || engine.IsPauseUpdateByKeyboard()) return false
      if (!intraday) {
        const visible = engine.GetKData()
        const count = engine.Frame.SubFrame[0].Frame.XPointCount
        if (visible && visible.DataOffset + count < visible.Data.length) {
          const { Date, Time } = visible.Data[visible.DataOffset]
          engine.CustomShow = { Date, Time, PageSize: count }
        }
      }
      // HQChart sets the delivery callback during SetOption.
      deliver!()
      return true
    }

    destroy()
    layout = nextLayout
    refreshStyle()
    chart = JSChart.Init(host)
    try {
      chart.SetOption({
        Type: intraday ? '分钟走势图' : '历史K线图',
        Symbol: stock.symbol,
        Language: 'CN',
        IsAutoUpdate: false,
        IsShowRightMenu: false,
        EnableVerifyRecvData: true,
        NetworkFilter(request, callback) {
          request.PreventDefault = true
          if (request.Name === requestName) {
            deliver = () => {
              const quote = 'stock' in currentData ? currentData.stock[0] : undefined
              if (quote && quote.yclose == null) {
                const prices = quote.minute.map((row) => row.price).filter((price) => price != null)
                request.Self.Frame.SubFrame[0].Frame.YSplitOperator.FixedYMaxMin = {
                  Min: Math.min(...prices), Max: Math.max(...prices),
                }
              }
              callback(currentData)
            }
            deliver()
          } else if (request.Name === 'KLineChartContainer::RequestFlowCapitalData') {
            callback({ code: 0, stock: [] })
          }
        },
        Border: border,
        ...(intraday ? {
          DayCount: 1,
          CorssCursorInfo: { Left: 2, Right: hasPreviousClose ? 1 : 2, Bottom: 1 },
          MinuteLine: { IsShowAveragePrice: hasAverage, SplitType: hasPreviousClose ? 0 : 2 },
          MinuteTitle: { IsShowName: false, IsShowTime: true },
          MinuteVol: { BarColorType: 1 },
          Frame: [
            { SplitCount: 5, IsShowLeftText: true, IsShowRightText: hasPreviousClose },
            { SplitCount: 2, Height: hasVolume ? 4 : 0 },
          ],
        } : {
          IsApiPeriod: true,
          CorssCursorInfo: { Left: 1, Right: 0, Bottom: 1 },
          KLine: { Period: klinePeriods[period], Right: 0, DrawType: 0, DragMode: 1, KLineDoubleClick: false },
          KLineTitle: {
            IsShowName: false,
            IsShowSettingInfo: false,
            IsShowDateTime: host.clientWidth >= 320,
            ShowPosition: { Type: 1, Margin: { Left: 8, Right: 8 } },
          },
          Windows: (hasVolume ? ['MA', 'VOL'] : ['MA']).map((Index) => ({
            Index, IsSinlgeLine: true, IsShowTitleArrow: false,
          })),
          Frame: [
            { SplitCount: 5, Height: 8, IsShowRightText: false },
            { SplitCount: 3, Height: 3, IsShowRightText: false },
          ],
        }),
      })
    } catch (error) {
      destroy()
      throw error
    }
    return true
  }

  function resizeChart() {
    if (!chart) return
    const engine = chart.JSChartContainer
    if (!engine) return
    if (!intraday) engine.TitlePaint[0].IsShowDateTime = host.clientWidth >= 320
    const ratioChanged = chartPixelRatio !== window.devicePixelRatio
    if (ratioChanged) {
      refreshStyle()
      chart.ReloadResource({ Border: border })
    }
    chart.OnSize({ XYSplit: ratioChanged })
  }

  function watchResolution() {
    resolution?.removeEventListener('change', watchResolution)
    resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    resolution.addEventListener('change', watchResolution)
    resizeChart()
  }

  const resize = new ResizeObserver(resizeChart)
  resize.observe(host)
  watchResolution()
  if (!intraday) host.addEventListener('wheel', handleWheel, { passive: false })
  return {
    render,
    destroy() {
      resize.disconnect()
      resolution?.removeEventListener('change', watchResolution)
      host.removeEventListener('wheel', handleWheel)
      destroy()
    },
  }
}
