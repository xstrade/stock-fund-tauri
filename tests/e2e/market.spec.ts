import { expect, test, type Route } from '@playwright/test'
import { loadProviderHistory, type HistoryPoint } from '../../src/chartSources'

type RequestRecord = {
  host?: string
  hostname?: string
  path: string
  token?: string
  accountId?: string
  searchParams?: URLSearchParams
}

test('分组管理沿用插件接口，删除失败时可安全重试', async ({ page }) => {
  let rejectDelete = true
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET, POST, DELETE',
  }
  await page.route('https://**/*', async route => {
    const request = route.request()
    const { hostname, pathname } = new URL(request.url())
    const method = request.method()
    if (hostname !== 'api.hqzs.top') return route.abort()
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers })
    const succeed = (data: unknown) => route.fulfill({ headers, json: { status: '000', data } })
    if (pathname === '/apis/account/login') return succeed({ token: 'fixture', account_id: 42 })
    expect(request.headers().token).toBe('fixture')
    expect(request.headers().accountid).toBe('42')
    if (pathname === '/apis/position/info') {
      return succeed({ groups: [{ group_id: 1, group_name: '默认分组', isDefault: 1, position: null }] })
    }
    if (pathname === '/apis/group') {
      expect(method).toBe('POST')
      expect(request.postDataJSON()).toEqual({ group_type: 1, group_name: '新组' })
      return succeed({ group_id: 2, group_name: '新组' })
    }
    if (pathname === '/apis/group/2' && method === 'POST') {
      expect(request.postDataJSON()).toEqual({ group_type: 1, group_name: '改名' })
      return succeed(1)
    }
    if (pathname === '/apis/group/2' && method === 'DELETE') {
      expect(request.postData()).toBeNull()
      if (!rejectDelete) return succeed(2)
      rejectDelete = false
      return route.fulfill({ headers, json: { status: '999', message: '暂时无法删除' } })
    }
    return route.abort()
  })
  await page.goto('/')
  await page.getByLabel('账号').fill('fixture')
  await page.getByLabel('密码').fill('fixture')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const manage = page.getByRole('button', { name: '管理分组' })
  const tabs = page.getByRole('navigation', { name: '分组' })
  const dialog = page.getByRole('dialog')
  await manage.click()
  await dialog.getByRole('button', { name: '新增分组' }).click()
  await dialog.getByLabel('分组名称').fill('新组')
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(tabs.getByRole('button', { name: '新组' })).toHaveAttribute('aria-current', 'page')
  await manage.click()
  await dialog.getByRole('button', { name: '重命名新组' }).click()
  await dialog.getByLabel('分组名称').fill('改名')
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(tabs.getByRole('button', { name: '改名' })).toHaveAttribute('aria-current', 'page')
  await manage.click()
  await dialog.getByRole('button', { name: '删除改名' }).click()
  await dialog.getByRole('button', { name: '确认删除' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('暂时无法删除')
  await expect(dialog).toContainText('及其中 0 条自选')
  await dialog.getByRole('button', { name: '确认删除' }).click()
  await expect(tabs.getByRole('button', { name: '默认分组' })).toHaveAttribute('aria-current', 'page')
})

test('腾讯分时只对明确标记的指数停用均价', async () => {
  const results = await Promise.all([
    { info_market: 1, info_code: '000001', stock_type: '指数', symbol: 'sh000001' },
    { info_market: 0, info_code: '000001', stock_type: '深市A股', symbol: 'sz000001' },
    { info_market: 1, info_code: '000001', symbol: 'sh000001' },
  ].map(async row => {
    const request = async <T>(url: URL): Promise<T> => {
      expect(url.hostname).toBe('proxy.finance.qq.com')
      expect(url.pathname).toBe('/ifzqgtimg/appstock/app/minute/query')
      expect(url.searchParams.get('code')).toBe(row.symbol)
      const quote = Array(31).fill('')
      quote[2] = row.info_code
      quote[4] = '1000'
      quote[30] = '20261218100000'
      return {
        code: 0,
        data: { [row.symbol]: {
          qt: { [row.symbol]: quote },
          data: { date: '20261218', data: ['0930 1010 20 60000', '1000 1020 25 85000'] },
        } },
      } as T
    }
    return loadProviderHistory(row, 'intraday', undefined, request, 'fixture')
  }))
  const [index, stock, unspecified] = results
  expect(index.map(point => point.averagePrice)).toEqual([null, null])
  expect(stock.map(point => point.averagePrice)).toEqual([30, 34])
  expect(unspecified).toEqual(stock)
  expect(index).toEqual(stock.map(point => ({ ...point, averagePrice: null })))
  expect(index.map(({ close, previousClose, volumeShares }) => [close, previousClose, volumeShares]))
    .toEqual([[1010, 1000, 2000], [1020, 1000, 500]])
})

for (const useTencent of [false, true]) {
  test(`真实模式登录、切到${useTencent ? '腾讯' : '东方财富备用节点'}报价并验证 K 线降级`, async ({ page }) => {
    const requests: RequestRecord[] = []
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.addInitScript(() => {
      window.chartLabels = []
      const fillText = CanvasRenderingContext2D.prototype.fillText
      CanvasRenderingContext2D.prototype.fillText = function (label, ...args) {
        if (this.canvas.classList.contains('jschart-drawing')) window.chartLabels.push(String(label))
        return fillText.call(this, label, ...args)
      }
    })
    const stock = { info_id: 7, info_market: 1, info_code: '600000', info_name: '模拟沪市' }
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    await page.route('https://**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
      requests.push({ host: url.host, path: url.pathname, token: request.headers().token })
      const json = (value: unknown) => route.fulfill({ headers, json: value })
      if (url.pathname.endsWith('/account/login')) return json({ status: '000', data: { token: 'fixture', account_id: 1 } })
      if (url.pathname.endsWith('/position/info')) {
        return json({ status: '000', data: { groups: [{ group_id: 1, group_name: '模拟自选', position: [stock] }] } })
      }
      if (url.pathname.endsWith('/ulist.np/get')) {
        expect(url.searchParams.get('fltt')).toBe('2')
        expect(url.searchParams.get('secids')).toBe('1.600000')
        if (useTencent || url.host === 'push2.eastmoney.com') return route.fulfill({ headers, status: 503 })
        if (url.host === '82.push2.eastmoney.com') {
          return json({ rc: 0, data: { diff: { 0: {
            f13: 1, f12: '600000', f2: 15.23, f3: 1.24, f5: 1234567, f6: 45678901,
          } } } })
        }
      }
      if (url.host === 'qt.gtimg.cn') {
        expect(url.pathname).toBe('/q=sh600000')
        const fields = Array(33).fill('')
        fields[2] = '600000'
        fields[3] = '15.23'
        fields[32] = '1.24'
        return route.fulfill({ headers, body: `v_sh600000="${fields.join('~')}";` })
      }
      if (url.pathname.endsWith('/trends2/get')) {
        if (useTencent) return route.fulfill({ headers, status: 503 })
        return json({ data: { code: '600000', market: 1, preClose: 10, trends: [
          '2026-11-12 09:30,10,200,10', '2026-11-12 10:30,11,300,10.6',
        ] } })
      }
      if (url.pathname.endsWith('/minute/query')) {
        expect(url.searchParams.get('code')).toBe('sh600000')
        if (!useTencent) return route.fulfill({ headers, status: 503 })
        const quote = Array(31).fill('')
        quote[2] = '600000'
        quote[4] = '10'
        quote[30] = '20261112103000'
        return json({ code: 0, data: { sh600000: {
          data: { date: '20261112', data: ['0930 10', '1030 11'] },
          qt: { sh600000: quote },
        } } })
      }
      if (url.pathname.endsWith('/kline/get') && url.host === 'push2his.eastmoney.com') return route.fulfill({ headers, status: 503 })
      if (url.pathname === '/push2his/api/qt/stock/kline/get' && url.host === 'noisy-disk-b11f.yxbzcy.workers.dev') {
        return route.fulfill({ headers, status: 503 })
      }
      if (url.pathname.endsWith('/kline/get') && url.host === 'push2.eastmoney.com') {
        return json({ data: { code: '600000', market: 1, klines: ['2026-11-12,10,11,12,9,1000'] } })
      }
      return route.abort()
    })

    await page.goto('/')
    await page.getByLabel('账号').fill('fixture')
    await page.getByLabel('密码').fill('fixture')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('15.23', { exact: true })).toBeVisible()
    await expect(page.getByText('+1.24%', { exact: true })).toBeVisible()
    expect(requests.filter(item => item.path.endsWith('/ulist.np/get')).map(item => item.host))
          .toEqual(useTencent
        ? ['push2.eastmoney.com', '82.push2.eastmoney.com', '80.push2.eastmoney.com', 'push2delay.eastmoney.com', 'push2delay2.eastmoney.com']
        : ['push2.eastmoney.com', '82.push2.eastmoney.com'])
    await page.getByRole('button', { name: '精简模式' }).click()
    await expect(page.getByText('15.23', { exact: true })).toBeVisible()
    await expect(page.getByText('+1.24%', { exact: true })).toBeVisible()
    await page.getByRole('banner', { name: '应用工具栏' }).click({ button: 'right' })
    await page.getByRole('button', { name: '退出精简模式' }).click()
    await page.getByRole('button', { name: /模拟沪市/ }).click()
    await expect(page.locator('canvas.jschart-drawing')).toBeVisible()
    await expect.poll(() => requests.filter(item => item.path.endsWith('/kline/get')).map(item => item.host))
      .toEqual([
        'push2his.eastmoney.com',
        'noisy-disk-b11f.yxbzcy.workers.dev',
        'noisy-disk-b11f.yxbzcy.workers.dev',
        'push2.eastmoney.com',
      ])
    await expect(page.getByText('正在加载历史行情')).toBeHidden()
    await expect(page.getByText(/行情数据源暂不可用|历史行情格式错误/)).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.chartLabels)).toContain('收:11.00')
    expect(await page.evaluate(() => window.chartLabels)).not.toContain('*仅学习使用*')
    await page.evaluate(() => { window.chartLabels = [] })
    await page.getByRole('button', { name: '分时', exact: true }).click()
    const canvas = page.locator('canvas.jschart-drawing')
    await expect(canvas).toBeVisible()
    await expect.poll(() => page.evaluate(() => window.chartLabels)).toContain('0%')
    const dimensions = await canvas.boundingBox()
    // Hit inside slot 61 (10:30), allowing for canvas pixel rounding.
    const x = 48 + (dimensions!.width - 48 - 55) * 61.65 / 242
    await canvas.hover({ position: { x, y: 65 } })
    await expect.poll(() => page.evaluate(() => window.chartLabels)).toContain('价:11.00')
    const labels = await page.evaluate(() => window.chartLabels)
    if (useTencent) expect(labels).not.toContain('均:10.60')
    else expect(labels).toContain('均:10.60')
    expect(await page.evaluate(() => window.chartLabels)).not.toContain('*仅学习使用*')
    expect(pageErrors).toEqual([])
    expect(requests.find(item => item.path.endsWith('/position/info'))?.token).toBe('fixture')
    expect(requests.filter(item => item.host !== 'api.hqzs.top').every(item => item.token === undefined)).toBe(true)
  })
}

for (const instrument of [
  {
    name: '港股分时、K线和搜索添加',
    market: '116',
    code: '00700',
    nameText: '腾讯控股',
    search: '00700',
    quoteSymbol: 'hk00700',
    previousClose: '348.40',
    intradayPrice: '344.00',
    hoverPrice: '341.00',
    klineHost: 'push2.eastmoney.com',
    intradayHost: 'proxy.finance.qq.com',
    primaryKlineHost: 'push2his.eastmoney.com',
  },
  {
    name: '美股分时、K线和搜索添加',
    market: '105',
    code: 'AAPL',
    nameText: '苹果',
    search: 'AAPL',
    quoteSymbol: 'usAAPL',
    previousClose: '352.45',
    intradayPrice: '349.21',
    hoverPrice: '350.00',
    klineHost: 'push2his.eastmoney.com',
    intradayHost: 'push2delay2.eastmoney.com',
    primaryKlineHost: 'push2his.eastmoney.com',
  },
]) {
  test(instrument.name, async ({ page }) => {
    const requests: RequestRecord[] = []
    const pageErrors: string[] = []
    const positions: { info_id: number; info_market: number; info_code: string; info_name: string; stock_type: string; price: number; zdf: number }[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.addInitScript(() => {
      window.chartLabels = []
      const fillText = CanvasRenderingContext2D.prototype.fillText
      CanvasRenderingContext2D.prototype.fillText = function (label, ...args) {
        if (this.canvas.classList.contains('jschart-drawing')) window.chartLabels.push(String(label))
        return fillText.call(this, label, ...args)
      }
    })

    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    const json = (route: Route, value: unknown) => route.fulfill({ headers, json: value })
    const stock = {
      info_id: 29, info_market: Number(instrument.market), info_code: instrument.code,
      info_name: instrument.nameText, stock_type: instrument.market === '116' ? '港股' : '美股',
      price: 349.21, zdf: -0.92,
    }
    await page.route('https://**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      const hostname = url.hostname
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
      requests.push({ hostname, path: url.pathname, token: request.headers().token,
        accountId: request.headers().accountid, searchParams: url.searchParams })

      if (url.pathname.endsWith('/account/login')) {
        return json(route, { status: '000', data: { token: 'fixture', account_id: 1 } })
      }
      if (url.pathname.endsWith('/position/info')) {
        return json(route, { status: '000', data: { groups: [{
          group_id: 1, group_name: '测试自选', position: [...positions],
        }] } })
      }
      if (url.pathname.endsWith('/position/operation/')) {
        const body = request.postDataJSON()
        expect(body).toMatchObject({
          group_id: 1, info_code: instrument.code, info_market: Number(instrument.market),
        })
        positions.push(stock)
        return json(route, { status: '000', data: {} })
      }
      if (url.pathname.endsWith('/Info/Search')) {
        expect(url.searchParams.get('and14')).toContain(instrument.search)
        return json(route, { Data: [{
          Name: instrument.nameText, Code: instrument.code,
          MktNum: Number(instrument.market), SecurityTypeName: stock.stock_type,
        }] })
      }
      if (url.pathname.endsWith('/ulist.np/get')) {
        const item = {
          f13: Number(instrument.market), f12: instrument.code,
          f2: Number(instrument.intradayPrice), f3: -0.92, f4: -3.24, f18: Number(instrument.previousClose),
          f5: 1234567, f6: 45678901,
        }
        return json(route, { rc: 0, data: { diff: { 0: item } } })
      }
      if (url.hostname === 'qt.gtimg.cn') {
        const fields = Array(38).fill('')
        fields[2] = instrument.market === '116' ? instrument.code : `${instrument.code}.OQ`
        fields[3] = instrument.intradayPrice
        fields[4] = instrument.previousClose
        fields[32] = '-0.92'
        return route.fulfill({ headers, body: `v_${instrument.quoteSymbol}="${fields.join('~')}";` })
      }
      if (url.pathname.endsWith('/kline/get')) {
        const primary = hostname === instrument.primaryKlineHost
        const extensionProxy = hostname === 'noisy-disk-b11f.yxbzcy.workers.dev'
        const eastmoneyAuxiliary = ['push2.eastmoney.com', 'push2delay.eastmoney.com', 'push2delay2.eastmoney.com'].includes(hostname)
        if (!primary && !extensionProxy && !eastmoneyAuxiliary) return route.fulfill({ headers, status: 503 })
        expect(url.searchParams.get('secid')).toBe(`${instrument.market}.${instrument.code}`)
        const klt = url.searchParams.get('klt')
        expect(['5', '15', '30', '60', '101', '102', '103']).toContain(klt)
        expect(url.searchParams.get('fqt')).toBe('1')
        expect(url.searchParams.get('iscca')).toBe('1')
        expect(url.searchParams.get('forcect')).toBe('1')
        expect(url.searchParams.get('lmt')).toBe('600')
        expect(url.searchParams.get('ut')).toBe('f057cbcbce2a86e2866ab8877db1d059')
        expect(url.searchParams.get('fields1')).toBe('f1,f2,f3,f4,f5')
        expect(url.searchParams.get('fields2')).toBe('f51,f52,f53,f54,f55,f56,f57,f59,f61')
        if (primary && (instrument.market === '116' || klt === '5')) {
          return route.fulfill({ headers, status: 503 })
        }
        if (extensionProxy) {
          expect(url.pathname).toBe('/push2his/api/qt/stock/kline/get')
          expect(request.headers().token).toBeUndefined()
          expect(request.headers().accountid).toBeUndefined()
        } else if (!primary) {
          return route.fulfill({ headers, status: 503 })
        }
        const minutes = Number(klt)
        const openingHour = instrument.market === '116' ? 9 : 22
        const klines = [5, 15, 30, 60].includes(minutes)
          ? [1, 2, 3].map((bar) => {
            const end = new Date(Date.UTC(2026, 10, 20, openingHour, 30 + minutes * bar))
            const candle = instrument.market === '105' && bar === 1
              ? ',350,349.4,351,349.5,1000'
              : ',350,350.5,351,349.5,1000'
            return end.toISOString().slice(0, 16).replace('T', ' ') + candle
          })
          : ['2026-11-18,350,349,353,348,1000']
        return json(route, { data: {
          code: instrument.code, market: Number(instrument.market), klines,
        } })
      }
      if (url.pathname.endsWith('/minute/query')) {
        expect(url.searchParams.get('code')).toBe(instrument.quoteSymbol)
        if (instrument.market !== '116') return route.fulfill({ headers, status: 503 })
        const quote = Array(31).fill('')
        quote[2] = instrument.code
        quote[4] = instrument.previousClose
        quote[30] = '2026/11/20 16:08:37'
        return json(route, { code: 0, data: { [instrument.quoteSymbol]: {
          data: {
            date: '20261120',
            data: [
              '0930 341.000 1855780 636947197.480',
              '0931 348.000 3311411 1139249072.680',
              '1559 343.600 38072159 13050368173.680',
              '1608 344.000 41094469 14089992865.680',
            ],
          },
          qt: { [instrument.quoteSymbol]: quote },
        } } })
      }
      if (url.pathname.endsWith('/trends2/get')) {
        if (hostname !== instrument.intradayHost) return route.fulfill({ headers, status: 503 })
        if (instrument.market !== '105') return route.fulfill({ headers, status: 503 })
        expect(url.searchParams.get('secid')).toBe('105.AAPL')
        expect(url.searchParams.get('iscca')).toBe('0')
        return json(route, { data: {
          code: 'AAPL', market: 105, preClose: 352.45,
          trends: [
            '2026-11-19 22:30,350.00,1000000,350.00',
            '2026-11-20 04:59,348.00,1500000,349.00',
            '2026-11-20 05:00,349.21,2000000,349.21',
          ],
        } })
      }
      return route.abort()
    })

    await page.goto('/')
    await page.getByLabel('账号').fill('fixture')
    await page.getByLabel('密码').fill('fixture')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('button', { name: '搜索股票' }).click()
    await page.getByLabel('股票名称或代码').fill(instrument.search)
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    await expect(page.getByText(instrument.code, { exact: false }).first()).toBeVisible()
    await page.getByRole('button', { name: '添加', exact: true }).click()
    await expect(page.getByRole('button', { name: new RegExp(instrument.nameText) })).toBeVisible()
    await page.getByRole('button', { name: new RegExp(instrument.nameText) }).click()
    const canvas = page.locator('canvas.jschart-drawing')
    await expect(canvas).toBeVisible()
    const currency = instrument.market === '116' ? '港元' : '美元'
    const f10 = page.locator('.chart-metrics')
    await expect(f10).toBeVisible()
    await expect(f10).toContainText('123.46万股')
    await expect(f10).toContainText(`4567.89万${currency}`)
    await expect(f10).toContainText('昨收')
    await expect(f10).toContainText(instrument.market === '116' ? '348.400' : '352.45')
    await expect(f10.getByText('F10 行情资料', { exact: true })).toHaveCount(0)
    await expect(f10.locator('details, summary')).toHaveCount(0)

    for (const [period, klt] of [['日 K', '101'], ['周 K', '102'], ['月 K', '103']]) {
      await page.getByRole('button', { name: period, exact: true }).click()
      await expect.poll(() => requests.some(item => item.path.endsWith('/kline/get') &&
        item.hostname === instrument.primaryKlineHost && item.searchParams?.get('klt') === klt)).toBe(true)
      if (instrument.market === '116') {
        await expect.poll(() => requests.some(item => item.hostname === 'noisy-disk-b11f.yxbzcy.workers.dev' &&
          item.searchParams?.get('klt') === klt)).toBe(true)
      }
      await expect(page.getByText(/行情数据源暂不可用|历史行情格式错误/)).toHaveCount(0)
    }

    const minutePeriods = [['5 分', '5', 935], ['15 分', '15', 945], ['30 分', '30', 1000], ['60 分', '60', 1030]] as const
    for (const [period, klt, firstBarTime] of minutePeriods) {
      await page.getByRole('button', { name: period, exact: true }).click()
      await expect.poll(() => requests.some(item => item.path.endsWith('/kline/get') &&
        item.hostname === instrument.primaryKlineHost && item.searchParams?.get('klt') === klt)).toBe(true)
      if (instrument.market === '116' || klt === '5') {
        await expect.poll(() => requests.some(item => item.hostname === 'noisy-disk-b11f.yxbzcy.workers.dev' &&
          item.searchParams?.get('klt') === klt)).toBe(true)
      }
      await expect(page.getByText(/行情数据源暂不可用|历史行情格式错误/)).toHaveCount(0)
      await expect.poll(() => canvas.evaluate((element) => {
        const chart = element as HTMLCanvasElement & {
          JSChartContainer: { GetKData(): { Data: { Date: number; Time: number; Close: number; Low: number }[] } | null }
        }
        return chart.JSChartContainer.GetKData()?.Data[0]?.Time
      })).toBe(firstBarTime)
      if (instrument.market === '105' && klt === '5') {
        await expect.poll(() => canvas.evaluate((element) => {
          const chart = element as HTMLCanvasElement & {
            JSChartContainer: { GetKData(): { Data: { Close: number; Low: number }[] } | null }
          }
          const candle = chart.JSChartContainer.GetKData()?.Data[0]
          return candle && { close: candle.Close, low: candle.Low }
        })).toEqual({ close: 349.4, low: 349.4 })
      }
    }

    await page.evaluate(() => { window.chartLabels = [] })
    await page.getByRole('button', { name: '分时', exact: true }).click()
    const bounds = await canvas.boundingBox()
    const axisLength = instrument.market === '116' ? 331 : 390
    const x = 48 + (bounds!.width - 48 - 55) * 0.5 / axisLength
    await canvas.hover({ position: { x, y: 65 } })
    await expect.poll(() => page.evaluate((price) => window.chartLabels.some(label => label.includes(price)), instrument.hoverPrice)).toBe(true)
    const labels = await page.evaluate(() => window.chartLabels)
    expect(labels).not.toContain('*仅学习使用*')
    expect(pageErrors).toEqual([])
    expect(requests.some(item => item.path.endsWith('/Info/Search'))).toBe(true)
    expect(requests.some(item => item.path.endsWith('/position/operation/'))).toBe(true)
    if (instrument.market === '105') {
      expect(labels).toContain('16:00')
      expect(labels).not.toContain('22:30')
    } else {
      expect(requests.some(item => item.hostname === 'proxy.finance.qq.com' &&
        item.path.endsWith('/minute/query'))).toBe(true)
      expect(labels).toContain('16:00')
      expect(labels).not.toContain('16:08')
    }

    await page.setViewportSize({ width: 290, height: 260 })
    const [name, code] = await Promise.all([
      page.getByRole('heading', { name: instrument.nameText }).boundingBox(),
      page.locator('.chart-title small').boundingBox(),
    ])
    expect(code!.x).toBeGreaterThan(name!.x)
    expect(code!.y).toBeLessThan(name!.y + name!.height)
    const [f10Bounds, periodsBounds] = await Promise.all([
      f10.boundingBox(),
      page.getByRole('group', { name: '图表周期' }).boundingBox(),
    ])
    expect(f10Bounds!.y).toBeGreaterThan(name!.y)
    expect(f10Bounds!.y + f10Bounds!.height).toBeLessThan(periodsBounds!.y)
    await expect(f10).toBeInViewport({ ratio: 0.95 })
    const lastPeriod = page.getByRole('button', { name: '月 K', exact: true })
    await lastPeriod.scrollIntoViewIfNeeded()
    await expect(lastPeriod).toBeInViewport({ ratio: 1 })
    await canvas.scrollIntoViewIfNeeded()
    await expect(canvas).toBeInViewport({ ratio: 0.95 })
  })
}

test('A 股分钟 K 线按扩展来源使用新浪各周期数据，并保留成交股数', async ({ page }) => {
  const requests: { host: string; scale?: string; datalen?: string; token?: string }[] = []
  const headers = { 'access-control-allow-origin': '*' }
  await page.route('https://**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    requests.push({ host: url.hostname, scale: url.searchParams.get('scale') ?? undefined,
      datalen: url.searchParams.get('datalen') ?? undefined, token: request.headers().token })
    if (url.hostname === 'push2his.eastmoney.com') return route.fulfill({ status: 503 })
    if (url.hostname === 'money.finance.sina.com.cn') {
      expect(url.pathname).toBe('/quotes_service/api/json_v2.php/CN_MarketData.getKLineData')
      expect(url.searchParams.get('symbol')).toBe('sh600000')
      expect(url.searchParams.get('ma')).toBe('no')
      if (url.searchParams.get('scale') === '5' && url.searchParams.get('datalen') === '60') {
        return route.fulfill({ status: 503 })
      }
      if (url.searchParams.get('scale') === '240') {
        return route.fulfill({ headers, json: [
          { day: '2026-11-19', open: '10.70', close: '10.80', high: '10.90', low: '10.60', volume: '876543' },
        ] })
      }
      return route.fulfill({ headers, json: [
        { day: '2026-11-20 09:35:00', open: '10.80', close: '10.82', high: '10.83', low: '10.79', volume: '123456' },
        { day: '2026-11-20 09:40:00', open: '10.82', close: '10.84', high: '10.85', low: '10.81', volume: '234567' },
      ] })
    }
    return route.abort()
  })
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const modulePath = '/src/chartSources.ts'
    const { loadProviderHistory } = await import(modulePath) as typeof import('../../src/chartSources')
    const request = async (url: URL, label: string, signal: AbortSignal) => {
      const response = await fetch(url, { signal })
      if (!response.ok) throw new Error(`${label} failed`)
      return response.json()
    }
    const row = { info_market: 1, info_code: '600000' }
    const periods = ['5min', '15min', '30min', '60min'] as const
    const output: [string, HistoryPoint[]][] = []
    for (const period of periods) {
      output.push([period, await loadProviderHistory(row, period, undefined, request, 'f057cbcbce2a86e2866ab8877db1d059')])
    }
    const daily = await loadProviderHistory(row, '1d', undefined, request, 'f057cbcbce2a86e2866ab8877db1d059')
    return { minutes: output, daily }
  })

  expect(requests.filter(item => item.host === 'money.finance.sina.com.cn').map(item => item.scale))
    .toEqual(['5', '15', '30', '60', '240', '5'])
  expect(requests.filter(item => item.host === 'money.finance.sina.com.cn').map(item => [item.datalen, item.token]))
    .toEqual([['600', undefined], ['600', undefined], ['600', undefined], ['600', undefined], ['600', undefined], ['60', undefined]])
  for (const [, points] of (result as { minutes: [string, HistoryPoint[]][] }).minutes) {
    expect(points).toHaveLength(2)
    expect(points[0]).toMatchObject({
      time: Date.parse('2026-11-20T09:35:00+08:00') / 1000,
      volume: null,
      volumeShares: 123456,
    })
    expect(points[1].volumeShares).toBe(234567)
  }
  const daily = (result as { daily: HistoryPoint[] }).daily
  expect(daily).toHaveLength(1)
  expect(daily[0]).toMatchObject({
    time: Date.parse('2026-11-19T00:00:00Z') / 1000,
    volumeShares: 876543,
  })
  expect(requests.filter(item => item.host === 'money.finance.sina.com.cn').map(item => item.scale))
    .toEqual(['5', '15', '30', '60', '240', '5'])
})
