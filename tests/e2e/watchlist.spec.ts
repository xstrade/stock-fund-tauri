import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.route('https://**/*', route => route.abort())
  await page.goto('/')
  await expect(page.getByRole('button', { name: /示例沪市/ })).toBeVisible()
  await expect(page.getByRole('banner', { name: '应用工具栏' }).getByRole('img', { name: '盯盘管家' })).toHaveCount(1)
})

async function openSettingsFromToolbar(page: import('@playwright/test').Page) {
  await page.getByRole('banner', { name: '应用工具栏' }).click({ button: 'right' })
  await page.getByRole('button', { name: '应用设置' }).click()
  await expect(page.getByRole('heading', { name: '应用设置' })).toBeVisible()
  await expect(page.getByRole('banner', { name: '应用工具栏' }).getByRole('img', { name: '盯盘管家' })).toHaveCount(1)
}

async function exitCompactFromToolbar(page: import('@playwright/test').Page) {
  await page.locator('.window-drag-handle').click({ button: 'right' })
  await page.getByRole('button', { name: '退出精简模式' }).click()
  await expect(page.locator('.shell')).not.toHaveClass('shell compact')
}

async function mockDesktop(page: import('@playwright/test').Page, commandHandler: string) {
  await page.route(url => new URL(url).pathname === '/', async route => {
    const response = await route.fetch()
    const html = (await response.text()).replace(
      '<script type="module" src="/src/main.ts"></script>',
      `<script type="module">
        import { mockIPC, mockWindows } from '/node_modules/@tauri-apps/api/mocks.js'
        mockWindows('main')
        window.isTauri = true
        let inner = { width: 780, height: 1020 }
        let decorations = true
        let monitorHeight = 1000
        const monitor = () => {
          const size = { width: 1600, height: monitorHeight }
          const position = { x: 0, y: 0 }
          return { size, position, scaleFactor: 2, workArea: { size, position } }
        }
        mockIPC((command, args) => {
          if (command === 'plugin:window|inner_size') return inner
          if (command === 'plugin:window|outer_size') return { ...inner, height: inner.height + (decorations ? 48 : 0) }
          if (command === 'plugin:window|scale_factor') return 2
          if (command === 'plugin:window|current_monitor') return monitor()
          if (command === 'plugin:window|set_decorations') decorations = args.value
          if (command === 'plugin:window|set_size') {
            const { width, height } = args.value.toJSON().Logical
            inner = { width: width * 2, height: height * 2 }
          }
          ${commandHandler}
          return null
        }, { shouldMockEvents: true })
      </script>
      <script type="module" src="/src/main.ts"></script>`,
    )
    await route.fulfill({ response, body: html })
  })
  await page.reload()
}

test('切换分组并搜索、添加、置顶、删除，重启页面后保留结果', async ({ page }) => {
  await page.getByRole('button', { name: '基金', exact: true }).click()
  const search = page.getByRole('textbox', { name: '股票名称或代码' })
  await expect(search).toBeHidden()
  await page.getByRole('button', { name: '搜索股票' }).click()
  await expect(search).toBeFocused()
  await search.fill('600000')
  await search.press('Enter')
  await page.getByRole('button', { name: '添加' }).click()
  const row = page.getByRole('listitem').filter({ hasText: '600000' })
  await row.getByRole('button', { name: '置顶' }).click()
  await expect(page.locator('.quotes li').first()).toContainText('600000')
  await search.press('Escape')
  await expect(search).toBeHidden()
  await page.reload()
  await page.getByRole('button', { name: '基金', exact: true }).click()
  await expect(page.locator('.quotes li').first()).toContainText('600000')
  await row.getByRole('button', { name: '删除' }).click()
  await expect(row).toHaveCount(0)
})

test('普通和精简列表可管理分组，取消删除保留自选', async ({ page }) => {
  const manage = page.getByRole('button', { name: '管理分组' })
  const dialog = page.getByRole('dialog')
  const tabs = page.getByRole('navigation', { name: '分组' })
  await manage.click()
  await expect(dialog.getByRole('button', { name: '删除我的自选' })).toHaveCount(0)
  await dialog.getByRole('button', { name: '新增分组' }).click()
  await dialog.getByLabel('分组名称').fill('基金')
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('分组名称已存在')
  await dialog.getByLabel('分组名称').fill('  长期关注  ')
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(tabs.getByRole('button', { name: '长期关注' })).toHaveAttribute('aria-current', 'page')

  await page.setViewportSize({ width: 230, height: 260 })
  await page.getByRole('button', { name: '精简模式' }).click()
  await manage.click()
  await dialog.getByRole('button', { name: '重命名长期关注' }).click()
  await expect(dialog.getByLabel('分组名称')).toHaveValue('长期关注')
  await dialog.getByLabel('分组名称').fill('待观察')
  await dialog.getByRole('button', { name: '保存' }).click()
  await page.reload()
  await expect(tabs.getByRole('button', { name: '待观察' })).toHaveAttribute('aria-current', 'page')

  await tabs.getByRole('button', { name: '基金', exact: true }).click()
  await manage.click()
  await dialog.getByRole('button', { name: '删除基金' }).click()
  await expect(dialog).toContainText('及其中 1 条自选')
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused()
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', { name: '关闭' }).click()
  await expect(page.getByRole('button', { name: '示例基金 C' })).toBeVisible()
  await manage.click()
  await dialog.getByRole('button', { name: '删除基金' }).click()
  await dialog.getByRole('button', { name: '确认删除' }).click()
  await expect(tabs.getByRole('button', { name: '待观察' })).toHaveAttribute('aria-current', 'page')
  await page.reload()
  await expect(tabs.getByRole('button', { name: '基金', exact: true })).toHaveCount(0)
})

test('分组滚动条溢出时悬停显示，拖动后不改变分组栏高度', async ({ page }) => {
  const strip = page.locator('.group-strip')
  const tabs = page.getByRole('navigation', { name: '分组' })
  const bar = page.getByRole('slider', { name: '横向滚动分组' })
  await expect(bar).toHaveCount(0)
  await page.evaluate(async () => {
    const marketModulePath: string = '/src/market.ts'
    const { loadGroups, saveDemoGroups } = await import(marketModulePath)
    const groups = await loadGroups()
    saveDemoGroups([...groups, ...Array.from({ length: 6 }, (_, index) => ({
      ...groups[1], group_id: 10 + index, group_name: `长名称测试分组 ${index + 1}`, position: [],
    }))])
  })
  await page.reload()
  const initialHeight = await tabs.evaluate(element => element.clientHeight)
  await expect(bar).toHaveCSS('opacity', '0')
  await strip.hover()
  await expect(bar).toHaveCSS('opacity', '1')
  const bounds = (await bar.boundingBox())!
  await page.mouse.move(bounds.x + 12, bounds.y + 4)
  await page.mouse.down()
  await page.mouse.move(bounds.x + bounds.width - 12, bounds.y + 4, { steps: 5 })
  await page.mouse.move(bounds.x + bounds.width - 12, bounds.y + 18)
  await expect(bar).toHaveCSS('opacity', '1')
  await page.mouse.up()
  await expect(bar).toHaveCSS('opacity', '0')
  await expect.poll(() => tabs.evaluate(element => element.scrollLeft)).toBeGreaterThan(100)
  expect(await tabs.evaluate(element => element.clientHeight)).toBe(initialHeight)
  await tabs.getByRole('button', { name: '长名称测试分组 6', exact: true }).click()
  await expect(tabs.getByRole('button', { name: '长名称测试分组 6', exact: true })).toHaveAttribute('aria-current', 'page')
})

test('打开图表、切换周期并返回自选', async ({ page }) => {
  await expect(page.locator('.sparkline polyline').first()).toBeVisible()
  await page.getByRole('button', { name: /示例沪市/ }).click()
  await expect(page.locator('canvas').first()).toBeVisible()
  for (const label of ['分时', '5 分', '15 分', '30 分', '60 分', '周 K', '月 K', '日 K']) {
    const control = page.getByRole('button', { name: label, exact: true })
    await control.click()
    await expect(control).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByText('正在加载历史行情')).toBeHidden()
    await expect(page.locator('canvas').first()).toBeVisible()
  }
  await page.getByRole('button', { name: '返回自选' }).click()
  await expect(page.locator('canvas')).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: '分组' })).toBeVisible()
})

test('K 线支持普通滚轮和小幅滚动缩放', async ({ page }) => {
  await page.getByRole('button', { name: /示例沪市/ }).click()
  await page.getByRole('button', { name: '日 K', exact: true }).click()
  const canvas = page.locator('.chart-canvas canvas').first()
  const visibleBars = () => canvas.evaluate((element) => {
    const chart = element as HTMLCanvasElement & {
      JSChartContainer: { Frame: { SubFrame: { Frame: { XPointCount: number } }[] } }
    }
    return chart.JSChartContainer.Frame.SubFrame[0].Frame.XPointCount
  })
  await canvas.hover()
  const initial = await visibleBars()
  await page.mouse.wheel(0, -120)
  await expect.poll(visibleBars).toBeLessThan(initial)
  const zoomedIn = await visibleBars()
  for (let step = 0; step < 3; step++) await page.mouse.wheel(0, 20)
  await expect.poll(visibleBars).toBeGreaterThan(zoomedIn)
})

test('窄窗口中 K 线只在左侧完整显示价格和成交量刻度', async ({ page }) => {
  await page.setViewportSize({ width: 290, height: 510 })
  await page.addInitScript(() => {
    const fillText = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (/^\d+(?:\.\d+)?[万亿]?$/.test(text)) {
        const canvas = this.canvas
        if (this.textAlign === 'right' && x < canvas.width / 3) {
          if (x - this.measureText(text).actualBoundingBoxLeft < 0) {
            canvas.dataset.clippedAxisLabel = String(text)
          }
          if (/[万亿]$/.test(text)) canvas.dataset.volumeAxisLabel = String(text)
          else canvas.dataset.priceAxisLabel = String(text)
        }
        if (this.textAlign === 'left' && x > canvas.width * 2 / 3 && y < canvas.height - 20) {
          canvas.dataset.rightAxisLabel = String(text)
        }
      }
      fillText.call(this, text, x, y, maxWidth)
    }
  })
  await page.reload()
  await page.getByRole('button', { name: /示例沪市/ }).click()
  await page.getByRole('button', { name: '日 K', exact: true }).click()
  const canvas = page.locator('.chart-canvas canvas').first()
  await expect(canvas).toHaveAttribute('data-price-axis-label', /\d/)
  await expect(canvas).toHaveAttribute('data-volume-axis-label', /[万亿]/)
  await expect(canvas).not.toHaveAttribute('data-right-axis-label')
  await expect(canvas).not.toHaveAttribute('data-clipped-axis-label')
})

test('调整窗口大小和显示缩放后保持图表字号', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 })
    const fillText = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      const label = String(text)
      const fontPixels = Number(this.font.match(/([\d.]+)px/)?.[1])
      const cssPixels = fontPixels * this.canvas.clientWidth / this.canvas.width
      const sample = `${cssPixels}:${this.canvas.width}`
      if (label.startsWith('开:')) this.canvas.dataset.priceTitle = sample
      if (label.startsWith('MA5:')) this.canvas.dataset.indicatorTitle = sample
      if (this.textAlign === 'right' && x < this.canvas.width / 3 && /^\d+\.\d+$/.test(label)) {
        this.canvas.dataset.priceTick = sample
      }
      fillText.call(this, text, x, y, maxWidth)
    }
  })
  await page.reload()
  await page.getByRole('button', { name: /示例沪市/ }).click()
  const canvas = page.locator('.chart-canvas canvas').first()
  const fonts = { 'data-price-title': 11, 'data-indicator-title': 11, 'data-price-tick': 12 }
  for (const [attribute, size] of Object.entries(fonts)) {
    await expect(canvas).toHaveAttribute(attribute, `${size}:736`)
  }

  for (const [width, height, scale] of [[600, 610, 2], [480, 510, 1], [390, 510, 1], [450, 510, 2]]) {
    await page.evaluate((value) => Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value }), scale)
    await page.setViewportSize({ width, height })
    const canvasWidth = (width - 22) * scale
    for (const [attribute, size] of Object.entries(fonts)) {
      await expect(canvas).toHaveAttribute(attribute, `${size}:${canvasWidth}`)
    }
  }
})

test('设置导入仅保留界面配置，并在最小尺寸显示精简列表', async ({ page }) => {
  await page.setViewportSize({ width: 230, height: 260 })
  await expect(page.getByRole('button', { name: '最小化' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '隐藏到托盘' })).toHaveCount(0)
  await openSettingsFromToolbar(page)
  await page.getByLabel('导入旧版设置').setInputFiles({
    name: 'legacy.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ config: { stockView: 'simple', startToTop: true, viewTransparency: 80 }, user: { token: 'fixture-only' } })),
  })
  await expect(page.getByLabel('精简列表')).toBeChecked()
  await page.getByRole('button', { name: '保存设置' }).click()
  await page.reload()
  await expect(page.locator('.shell')).toHaveClass('shell compact')
  await expect(page.locator('.sparkline')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '窗口置顶' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '隐藏到托盘' })).toBeVisible()
  await page.getByRole('banner', { name: '应用工具栏' }).click({ button: 'right' })
  await expect(page.getByRole('button', { name: '最小化' })).toBeVisible()
  await expect(page.getByRole('button', { name: '退出精简模式' })).toBeVisible()
  await page.getByRole('button', { name: '退出精简模式' }).click()
  await expect(page.locator('.shell')).not.toHaveClass('shell compact')
  await page.getByRole('button', { name: '精简模式' }).click()
  await expect(page.locator('.shell')).toHaveClass('shell compact')
  await expect(page.getByRole('navigation', { name: '分组' }).getByRole('button').first()).toHaveCSS('font-size', '11px')
  await expect(page.locator('.window-drag-handle')).toHaveAttribute('data-tauri-drag-region', '')
  await expect(page.locator('.toolbar')).not.toHaveAttribute('data-tauri-drag-region')
  await expect(page.locator('.shell')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.8)')
  await expect(page.locator('.compact .stock').first()).toHaveCSS('color', 'rgb(189, 189, 189)')
  for (const selector of ['.toolbar', '.quote-table']) {
    await expect(page.locator(selector)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(page.locator(selector)).toHaveCSS('background-image', 'none')
  }
  await expect(page.locator('.quote-price').nth(1)).toHaveText('12.6')
  const price = await page.locator('.quote-price').first().boundingBox()
  const change = await page.locator('.quote-change').first().boundingBox()
  expect(price).not.toBeNull()
  expect(change).not.toBeNull()
  expect(price!.x).toBeLessThan(change!.x)
  expect(price!.y).toBe(change!.y)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('desktop-settings') ?? 'null')))
    .toEqual({
      compact: true, pinned: true, backgroundOpacity: 80, textOpacity: 100, shortcut: 'Alt+Z',
      previousGroupShortcut: '', nextGroupShortcut: '',
    })
})

test('精简模式从原分组打开分时，返回和重启后恢复滚动位置', async ({ page }) => {
  await page.evaluate(async () => {
    const marketModulePath: string = '/src/market.ts'
    const { loadGroups, saveDemoGroups } = await import(marketModulePath)
    const groups = await loadGroups()
    const fund = groups[1].position[0]
    groups[1].position = Array.from({ length: 24 }, (_, index) => ({
      ...fund,
      info_code: String(510300 + index),
      info_name: `示例基金 ${index + 1}`,
    }))
    saveDemoGroups(groups)
  })
  await page.reload()
  const group = page.getByRole('navigation', { name: '分组' })
  await group.getByRole('button', { name: '基金', exact: true }).click()
  await page.getByRole('button', { name: '精简模式' }).click()
  await expect(page.locator('.shell')).toHaveClass('shell compact')
  await expect(group.getByRole('button', { name: '基金', exact: true })).toHaveAttribute('aria-current', 'page')
  await page.setViewportSize({ width: 230, height: 365 })
  const list = page.locator('.watchlist')
  await list.evaluate(element => { element.scrollTop = 160 })
  await expect.poll(() => page.evaluate(() => localStorage.getItem('watchlist:demo:scroll:2'))).toBe('160')

  await page.getByRole('button', { name: '示例基金 10', exact: true }).click()
  await expect(page.getByRole('button', { name: '分时', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('canvas').first()).toBeVisible()
  await page.getByRole('button', { name: '返回自选' }).click()
  await expect(group.getByRole('button', { name: '基金', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(160)
  await group.getByRole('button', { name: '我的自选', exact: true }).click()
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(0)
  await group.getByRole('button', { name: '基金', exact: true }).click()
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(160)

  await page.reload()
  await expect(group.getByRole('button', { name: '基金', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.shell')).toHaveClass('shell compact')
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(160)
  await exitCompactFromToolbar(page)
})

test('精简版单行工具栏能切组、搜索和打开右键菜单', async ({ page }) => {
  await page.setViewportSize({ width: 230, height: 365 })
  await page.getByRole('button', { name: '精简模式' }).click()
  await expect(page.locator('.shell')).toHaveClass('shell compact')

  const toolbar = page.getByRole('banner', { name: '应用工具栏' })
  await expect(toolbar.getByRole('img', { name: '盯盘管家' })).toHaveCount(0)
  const group = page.getByRole('navigation', { name: '分组' })
  const drag = page.locator('.window-drag-handle')
  const searchButton = page.getByRole('button', { name: '搜索股票' })
  const pinButton = page.getByRole('button', { name: '窗口置顶' })
  const closeButton = page.getByRole('button', { name: '隐藏到托盘' })

  await expect(page.getByRole('button', { name: '更多操作' })).toHaveCount(0)
  for (const control of [drag, searchButton, pinButton, closeButton]) {
    await expect(control).toBeVisible()
  }
  const boxes = await Promise.all([drag, searchButton, pinButton, closeButton]
    .map(control => control.boundingBox()))
  expect(boxes.every(Boolean)).toBe(true)
  const positions = boxes.map(box => ({ x: box!.x, right: box!.x + box!.width, y: box!.y }))
  for (let index = 1; index < positions.length; index++) {
    expect(positions[index].x).toBeGreaterThanOrEqual(positions[index - 1].right)
    expect(Math.abs(positions[index].y - positions[0].y)).toBeLessThanOrEqual(8)
  }
  expect(positions[1].x).toBeGreaterThanOrEqual(positions[0].right)
  await expect(toolbar).not.toHaveAttribute('data-tauri-drag-region')
  await expect(drag).toHaveAttribute('data-tauri-drag-region', '')

  const rowY = (await page.locator('.quote-row').first().boundingBox())!.y
  await searchButton.click()
  await expect(toolbar.getByRole('img', { name: '盯盘管家' })).toHaveCount(0)
  const searchInput = page.getByRole('textbox', { name: '股票名称或代码' })
  await expect(searchInput).toBeFocused()
  await expect(closeButton).toBeVisible()
  await expect(group).toBeVisible()
  await expect(drag).toHaveCount(0)
  await expect(searchButton).toHaveCount(0)
  await expect(pinButton).toHaveCount(0)
  expect((await page.locator('.quote-row').first().boundingBox())!.y).toBe(rowY)
  await searchInput.fill('600000')
  await searchInput.press('Enter')
  await expect(page.getByRole('button', { name: '添加' })).toBeVisible()
  expect((await page.locator('.quote-row').first().boundingBox())!.y).toBe(rowY)
  await page.getByRole('button', { name: '取消搜索' }).click()
  await expect(searchInput).toHaveCount(0)
  await expect(group).toBeVisible()
  await expect(searchButton).toBeVisible()
  await expect(page.getByRole('button', { name: '添加' })).toHaveCount(0)
  await searchButton.click()
  const reopenedSearch = page.getByRole('textbox', { name: '股票名称或代码' })
  await expect(reopenedSearch).toBeFocused()
  await reopenedSearch.fill('600000')
  await reopenedSearch.press('Escape')
  await expect(reopenedSearch).toHaveCount(0)
  await expect(page.getByRole('button', { name: '添加' })).toHaveCount(0)

  await drag.click({ button: 'right' })
  const menu = page.getByRole('group', { name: '窗口操作' })
  await expect(menu.getByRole('button', { name: '应用设置' })).toBeVisible()
  await expect(menu.getByRole('button', { name: '最小化' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await toolbar.focus()
  await page.keyboard.press('Shift+F10')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('button').first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await drag.click({ button: 'right' })
  await drag.click()
  await expect(menu).toBeHidden()
  await drag.click({ button: 'right' })
  await menu.getByRole('button', { name: '应用设置' }).click()
  await expect(page.getByRole('heading', { name: '应用设置' })).toBeVisible()
})

test('自定义快捷键可唤出自选并左右切换分组，设置在重启后保留', async ({ page }) => {
  await openSettingsFromToolbar(page)
  await page.getByLabel('唤出自选页面').fill('Alt+Q')
  const previousGroupShortcut = page.getByLabel('向左切换分组')
  await previousGroupShortcut.press('Alt+ArrowLeft')
  await expect(previousGroupShortcut).toHaveValue('Alt+ArrowLeft')
  await page.getByLabel('向右切换分组').fill('Alt+ArrowRight')
  await page.getByRole('button', { name: '保存设置' }).click()

  const group = page.getByRole('navigation', { name: '分组' })
  await expect(group).toBeVisible()
  await group.press('Alt+ArrowRight')
  await expect(group.getByRole('button', { name: '基金', exact: true })).toHaveAttribute('aria-current', 'page')
  await page.keyboard.press('Alt+ArrowLeft')
  await expect(group.getByRole('button', { name: '我的自选', exact: true })).toHaveAttribute('aria-current', 'page')

  await page.getByRole('button', { name: '示例沪市' }).click()
  await page.keyboard.press('Alt+Q')
  await expect(group).toBeVisible()

  await page.reload()
  await openSettingsFromToolbar(page)
  await expect(page.getByLabel('唤出自选页面')).toHaveValue('Alt+Q')
  await expect(page.getByLabel('向左切换分组')).toHaveValue('Alt+ArrowLeft')
  await expect(page.getByLabel('向右切换分组')).toHaveValue('Alt+ArrowRight')
})

test('重复快捷键提示冲突且不覆盖已保存的设置', async ({ page }) => {
  await openSettingsFromToolbar(page)
  await page.getByLabel('唤出自选页面').fill('Alt+Q')
  await page.getByLabel('向左切换分组').fill('Alt+ArrowLeft')
  await page.getByLabel('向右切换分组').fill('Alt+ArrowRight')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.getByRole('navigation', { name: '分组' })).toBeVisible()

  const savedSettings = await page.evaluate(() => localStorage.getItem('desktop-settings'))
  await openSettingsFromToolbar(page)
  await page.getByLabel('向左切换分组').fill('Alt+Q')
  await page.getByRole('button', { name: '保存设置' }).click()

  await expect(page.getByRole('status')).toContainText('三个快捷键不能重复')
  await expect(page.getByRole('button', { name: '保存设置' })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('desktop-settings'))).toBe(savedSettings)
})

test('模拟 Tauri 快捷键注册失败并通过托盘事件返回自选', async ({ page }) => {
  await page.addInitScript(() => {
    window.__shortcutBridge = { active: null, attempts: [] }
    window.__windowActions = []
  })
  await mockDesktop(page, `
    if (command === 'plugin:window|close') window.__windowActions.push(command)
    if (command === 'set_shortcut') {
      window.__shortcutBridge.attempts.push(args.shortcut)
      if (args.shortcut === 'Alt+W') throw new Error('快捷键已被占用')
      window.__shortcutBridge.active = args.shortcut
    }
  `)
  await openSettingsFromToolbar(page)
  await page.getByLabel('唤出自选页面').fill('Alt+Q')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.getByRole('navigation', { name: '分组' })).toBeVisible()

  const savedSettings = await page.evaluate(() => localStorage.getItem('desktop-settings'))
  await openSettingsFromToolbar(page)
  await page.getByLabel('唤出自选页面').fill('Alt+W')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect.poll(() => page.evaluate(() => window.__shortcutBridge.attempts)).toContain('Alt+W')
  await expect(page.getByRole('status')).toContainText('快捷键已被占用')
  expect(await page.evaluate(() => localStorage.getItem('desktop-settings'))).toBe(savedSettings)
  expect(await page.evaluate(() => window.__shortcutBridge.active)).toBe('Alt+Q')
  expect(await page.evaluate(() => window.__shortcutBridge.attempts)).toContain('Alt+W')

  const emitWatchlist = (action = 'watchlist') => page.evaluate(async (payload) => {
    const eventModulePath: string = '/node_modules/@tauri-apps/api/event.js'
    const { emit } = await import(eventModulePath)
    await emit('tray-action', payload)
  }, action)
  const previousGroupShortcut = page.getByLabel('向左切换分组')
  await previousGroupShortcut.focus()
  await emitWatchlist('watchlist-focused')
  await expect(previousGroupShortcut).toHaveValue('Alt+Q')
  await emitWatchlist()
  await expect(page.getByRole('navigation', { name: '分组' })).toBeVisible()
  await page.getByRole('button', { name: '示例沪市' }).click()
  await expect(page.locator('canvas').first()).toBeVisible()
  await emitWatchlist()
  await expect(page.getByRole('navigation', { name: '分组' })).toBeVisible()
  await expect(page.locator('canvas')).toHaveCount(0)

  await page.getByRole('button', { name: '示例沪市' }).click()
  await expect(page.locator('canvas').first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('canvas')).toHaveCount(0)
  expect(await page.evaluate(() => window.__windowActions)).toHaveLength(0)

  await page.getByRole('button', { name: '精简模式' }).click()
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => window.__windowActions)).toHaveLength(1)
  await emitWatchlist('watchlist-toggle')
  await expect.poll(() => page.evaluate(() => window.__windowActions)).toHaveLength(2)

  await openSettingsFromToolbar(page)
  await previousGroupShortcut.focus()
  await emitWatchlist('watchlist-toggle')
  await expect(previousGroupShortcut).toHaveValue('Alt+Q')
  expect(await page.evaluate(() => window.__windowActions)).toHaveLength(2)

  await previousGroupShortcut.fill('')
  await page.getByLabel('背景不透明度').fill('0')
  await page.getByLabel('文字不透明度').fill('0')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.locator('.shell')).toHaveCSS('opacity', '0')
  await expect.poll(() => page.evaluate(() => window.__windowActions)).toHaveLength(3)
  await emitWatchlist('show')
  await expect(page.getByRole('heading', { name: '应用设置' })).toBeVisible()
  await expect(page.locator('.shell')).toHaveCSS('opacity', '1')
  await page.getByRole('button', { name: '取消' }).click()
  await expect.poll(() => page.evaluate(() => window.__windowActions)).toHaveLength(4)
  await emitWatchlist('watchlist')
  await expect(page.getByLabel('背景不透明度')).toHaveValue('0')
  await expect(page.getByLabel('文字不透明度')).toHaveValue('0')
})

test('背景和文字不透明度独立生效，取消与重启后保留已保存设置', async ({ page }) => {
  const shell = page.locator('.shell')
  const price = page.locator('.quote-price').first()
  const background = page.getByLabel('背景不透明度')
  const text = page.getByLabel('文字不透明度')
  await expect(shell).toHaveCSS('background-color', 'rgba(255, 255, 255, 0.95)')
  await openSettingsFromToolbar(page)
  await expect(background).toHaveAttribute('min', '0')
  await expect(text).toHaveAttribute('min', '0')
  await background.fill('5')
  await text.fill('30')
  await expect(shell).toHaveCSS('background-image', /linear-gradient/)
  await expect(shell).toHaveCSS('opacity', '1')
  await page.getByRole('button', { name: '取消' }).click()
  await openSettingsFromToolbar(page)
  await expect(background).toHaveValue('95')
  await expect(text).toHaveValue('100')
  await background.fill('0')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(shell).toHaveCSS('background-color', 'rgba(255, 255, 255, 0)')
  await expect(page.locator('.quote-table')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(price).toHaveCSS('-webkit-text-fill-color', 'color(srgb 0.101961 0.137255 0.188235)')
  await page.reload()
  await openSettingsFromToolbar(page)
  await expect(background).toHaveValue('0')
  await expect(text).toHaveValue('100')
  await background.fill('100')
  await text.fill('40')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(shell).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(price).toHaveCSS('-webkit-text-fill-color', /\/ 0\.4\)$/)
  await page.getByRole('button', { name: '精简模式' }).click()
  await expect(shell).toHaveCSS('background-color', 'rgb(0, 0, 0)')
  await expect(price).toHaveCSS('-webkit-text-fill-color', /\/ 0\.4\)$/)
  await openSettingsFromToolbar(page)
  await background.fill('60')
  await text.fill('0')
  await page.getByRole('button', { name: '保存设置' }).click()
  await page.reload()
  await expect(shell).toHaveClass('shell compact')
  await expect(shell).toHaveCSS('opacity', '1')
  await expect(shell).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.6)')
  await expect(price).toHaveCSS('-webkit-text-fill-color', /\/ 0\)$/)
})

test('旧版 Tauri 不透明度迁移到两项并规范化越界设置', async ({ page }) => {
  for (const [value, background, text] of [[0, '0', '0'], [-20, '0', '0'], [120, '100', '100'], [null, '95', '100']] as const) {
    await page.evaluate(value => localStorage.setItem('desktop-settings', JSON.stringify({ opacity: value })), value)
    await page.reload()
    await openSettingsFromToolbar(page)
    await expect(page.locator('.shell')).toHaveCSS('opacity', '1')
    await expect(page.getByLabel('背景不透明度')).toHaveValue(background)
    await expect(page.getByLabel('文字不透明度')).toHaveValue(text)
  }
})

test('打开设置解除窗口置顶，返回行情应用保存的偏好', async ({ page }) => {
  await mockDesktop(page, `
    if (command === 'plugin:window|set_always_on_top') {
      document.documentElement.dataset.alwaysOnTop = String(args.value)
    }
  `)
  const level = page.locator('html')
  const pin = page.getByLabel('行情窗口置顶')
  const save = page.getByRole('button', { name: '保存设置' })
  await expect(level).toHaveAttribute('data-always-on-top', 'false')
  await openSettingsFromToolbar(page)
  await pin.check()
  await expect(level).toHaveAttribute('data-always-on-top', 'false')
  await save.click()
  await expect(level).toHaveAttribute('data-always-on-top', 'true')
  await page.reload()
  await expect(level).toHaveAttribute('data-always-on-top', 'true')
  await openSettingsFromToolbar(page)
  await expect(level).toHaveAttribute('data-always-on-top', 'false')
  await expect(pin).toBeChecked()
  await pin.uncheck()
  await page.getByRole('button', { name: '取消' }).click()
  await expect(level).toHaveAttribute('data-always-on-top', 'true')
  await openSettingsFromToolbar(page)
  await expect(level).toHaveAttribute('data-always-on-top', 'false')
  await pin.uncheck()
  await save.click()
  await expect(level).toHaveAttribute('data-always-on-top', 'false')
})

test('自选窗口随分组和屏幕调整高度，列表左右各留 4px', async ({ page }) => {
  await page.evaluate(async () => {
    const marketModulePath: string = '/src/market.ts'
    const { loadGroups, saveDemoGroups } = await import(marketModulePath)
    const groups = await loadGroups()
    groups[0].position = groups[0].position.slice(0, 1)
    groups[1].position = Array.from({ length: 30 }, (_, index) => ({
      ...groups[1].position[0], info_code: String(510300 + index),
    }))
    saveDemoGroups(groups)
  })
  await mockDesktop(page, `
    if (command === 'resize_test_monitor') monitorHeight = args.height
    if (command === 'resize_test_native') inner = { ...inner, width: args.width * 2 }
    if (command === 'plugin:window|set_size') {
      document.body.dataset.windowHeight = inner.height / 2
      document.body.dataset.windowWidth = inner.width / 2
    }
  `)
  const height = () => page.locator('body').getAttribute('data-window-height')
  await expect.poll(async () => Number(await height())).toBeGreaterThan(100)
  await expect.poll(async () => Number(await height())).toBeLessThan(180)
  const table = page.locator('.quote-table')
  await expect(table).toHaveCSS('margin-left', '4px')
  await expect(table).toHaveCSS('margin-right', '4px')

  const group = page.getByRole('navigation', { name: '分组' })
  await group.getByRole('button', { name: '基金', exact: true }).click()
  await expect.poll(height).toBe('326')
  const resize = async (edge: 'right' | 'bottom', dx: number, dy: number) => {
    const handle = (await page.locator(`.resize-${edge}`).boundingBox())!
    const x = handle.x + handle.width / 2
    const y = handle.y + handle.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy)
    await page.mouse.up()
  }
  const savedSize = () => page.evaluate(() => JSON.parse(localStorage.getItem('watchlist-window-size') ?? '{}'))
  await resize('right', -28, 0)
  await expect.poll(savedSize).toEqual({ normalWidth: 362 })
  await resize('bottom', 0, -76)
  await expect.poll(savedSize).toEqual({ normalWidth: 362, maxHeight: 250 })
  await group.getByRole('button', { name: '我的自选', exact: true }).click()
  await expect.poll(async () => Number(await height())).toBeLessThan(180)
  await expect(page.locator('body')).toHaveAttribute('data-window-width', '362')
  await group.getByRole('button', { name: '基金', exact: true }).click()
  await expect.poll(height).toBe('250')
  await page.reload()
  await expect.poll(height).toBe('250')
  await expect(page.locator('body')).toHaveAttribute('data-window-width', '362')
  await page.getByRole('button', { name: '精简模式' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-window-width', '230')
  await expect.poll(height).toBe('250')
  await expect(page.locator('.shell')).toHaveCSS('padding-left', '4px')
  await expect(page.locator('.shell')).toHaveCSS('padding-right', '4px')
  await page.evaluate(async () => {
    const corePath: string = '/node_modules/@tauri-apps/api/core.js'
    const eventPath: string = '/node_modules/@tauri-apps/api/event.js'
    const { invoke } = await import(corePath)
    const { emit, TauriEvent } = await import(eventPath)
    await invoke('resize_test_monitor', { height: 450 })
    await emit(TauriEvent.WINDOW_MOVED, { x: 200, y: 0 })
  })
  await expect.poll(height).toBe('225')
  await expect.poll(savedSize).toEqual({ normalWidth: 362, maxHeight: 250 })
  await page.setViewportSize({ width: 230, height: 225 })
  await expect.poll(() => page.locator('.watchlist').evaluate(list => list.scrollHeight > list.clientHeight)).toBe(true)
  await group.getByRole('button', { name: '我的自选', exact: true }).click()
  await expect.poll(height).toBe('86')
  await page.getByRole('button', { name: '管理分组' }).click()
  await expect.poll(height).toBe('225')
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click()
  await expect.poll(height).toBe('86')

  await page.evaluate(async () => {
    const corePath: string = '/node_modules/@tauri-apps/api/core.js'
    const eventPath: string = '/node_modules/@tauri-apps/api/event.js'
    const { invoke } = await import(corePath)
    const { emit, TauriEvent } = await import(eventPath)
    await invoke('resize_test_native', { width: 310 })
    await emit(TauriEvent.WINDOW_RESIZED, { width: 620, height: 172 })
  })
  await expect.poll(savedSize).toEqual({ normalWidth: 362, compactWidth: 310, maxHeight: 250 })
})
