import { expect, test, type Page } from '@playwright/test'

type Snapshot = { revision: number; status: string } & Record<string, unknown>
type Action = { command: string; args?: Record<string, unknown> }
type UpdaterFixture = {
  publishUpdate: (snapshot: Snapshot) => void
  finishCheck: () => void
}

const cached = { version: '0.1.4', notes: '改善行情显示', error: null }

async function mountUpdater(page: Page, initial: Snapshot) {
  const commands: Action[] = []
  await page.route('https://**/*', route => route.abort())
  await page.exposeFunction('recordUpdateCommand', (command: string, args?: Record<string, unknown>) => {
    commands.push({ command, args })
  })
  await page.addInitScript(initial => {
    const callbacks = new Map<number, (event: unknown) => void>()
    const listeners = new Map<string, number>()
    const native = window as unknown as {
      recordUpdateCommand: (command: string, args?: Record<string, unknown>) => Promise<void>
    }
    let snapshot = initial
    let completeCheck: (() => void) | undefined
    const read = () => ({ current_version: '0.1.3', ...snapshot })
    Object.assign(window, {
      isTauri: true,
      publishUpdate(next: Snapshot) {
        if (next.revision > snapshot.revision) snapshot = next
        callbacks.get(listeners.get('app-update-status')!)?.({
          payload: { current_version: '0.1.3', ...next },
        })
      },
      finishCheck() {
        completeCheck?.()
      },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' } },
        transformCallback(callback: (event: unknown) => void) {
          const id = callbacks.size
          callbacks.set(id, callback)
          return id
        },
        async invoke(command: string, args?: Record<string, unknown>) {
          if (command === 'plugin:event|listen' && args) {
            listeners.set(String(args.event), Number(args.handler))
            return args.handler
          }
          if (command === 'app_update_status') return read()
          if (['check_app_update', 'install_app_update', 'restart_after_update'].includes(command)) {
            await native.recordUpdateCommand(command, args)
            if (command === 'check_app_update') await new Promise<void>(resolve => { completeCheck = resolve })
          }
        },
      },
    })
  }, initial)
  await page.goto('/')
  const panel = page.getByRole('region', { name: '应用更新' })
  const publish = (snapshot: Snapshot) => page.evaluate(value => {
    (window as unknown as UpdaterFixture).publishUpdate(value)
  }, snapshot)
  const finishCheck = () => page.evaluate(() => (window as unknown as UpdaterFixture).finishCheck())
  return { commands, panel, publish, finishCheck }
}

test('精简模式可收起单行提醒，更新详情在设置中查看', async ({ page }) => {
  const { commands, panel, publish } = await mountUpdater(page, { revision: 1, status: 'current' })
  await page.getByRole('button', { name: '精简模式' }).click()
  await page.setViewportSize({ width: 230, height: 365 })
  const list = page.locator('.watchlist')
  const initialY = (await list.boundingBox())!.y
  const notice = page.getByRole('group', { name: '应用更新提醒' })
  const download = { status: 'downloading', version: '0.1.4', cached: null, total_bytes: 4096 }

  await publish({ revision: 2, ...download, downloaded_bytes: 1024 })
  await expect(notice.getByText('更新下载中')).toBeVisible()
  await expect(notice.getByText('查看', { exact: true })).toBeVisible()
  expect((await list.boundingBox())!.y - initialY).toBeLessThan(40)
  await expect(page.getByRole('progressbar')).toBeHidden()
  await notice.getByRole('button', { name: '收起更新提醒' }).click()
  await expect(notice).toBeHidden()
  expect((await list.boundingBox())!.y).toBe(initialY)

  await publish({ revision: 3, ...download, downloaded_bytes: 2048 })
  await publish({ revision: 4, status: 'verifying', version: '0.1.4', cached: null })
  await expect(notice).toBeHidden()
  await publish({ revision: 5, status: 'error', error: 'download' })
  await expect(page.getByText('下载更新失败，请重试。')).toBeHidden()
  await publish({ revision: 6, status: 'ready', ...cached })
  await notice.getByRole('button', { name: '版本 0.1.4 可安装' }).click()
  await page.setViewportSize({ width: 390, height: 510 })
  await expect(panel.getByText('当前运行版本 0.1.3')).toBeVisible()
  await expect(panel.getByRole('button', { name: '安装 0.1.4' })).toBeEnabled()
  expect(commands).toEqual([])

  await publish({ revision: 3, ...download, downloaded_bytes: 2048 })
  await expect(panel.getByRole('button', { name: '安装 0.1.4' })).toBeVisible()
})

test('已有缓存时检查仍有反馈，失败可重试且可安装缓存版本', async ({ page }) => {
  const { commands, panel, publish, finishCheck } = await mountUpdater(page, {
    revision: 1, status: 'ready', ...cached,
  })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const check = panel.getByRole('button', { name: '检查更新', exact: true })
  const install = panel.getByRole('button', { name: '安装 0.1.4' })
  await check.click()
  await expect(panel.getByText('正在检查更新…')).toBeVisible()
  await expect(check).toBeDisabled()
  await expect(install).toBeEnabled()
  await publish({ revision: 2, status: 'checking', cached })
  await expect(install).toBeEnabled()
  await expect.poll(() => commands.map(entry => entry.command)).toEqual(['check_app_update'])
  await publish({ revision: 3, status: 'ready', ...cached, error: 'download' })
  await finishCheck()
  await expect(panel.getByText('新版下载失败，仍可安装已下载的版本。')).toBeVisible()
  await expect(install).toBeEnabled()
  await panel.getByRole('button', { name: '重试检查更新' }).click()
  await expect.poll(() => commands.map(entry => entry.command)).toEqual(['check_app_update', 'check_app_update'])

  await publish({ revision: 4, status: 'error', error: 'verify', message: 'https://example.invalid/latest.json' })
  await finishCheck()
  await expect(panel.getByText('更新包验签失败，请重新检查更新。')).toBeVisible()
  await expect(panel.getByText('https://example.invalid/latest.json')).toBeHidden()
  await expect(panel.getByRole('button', { name: '重试检查更新' })).toBeEnabled()
  await expect(install).toBeHidden()
})

test('显示实际进度，区分正在下载与待安装版本，明确下一次启动版本', async ({ page }) => {
  const { commands, panel, publish } = await mountUpdater(page, { revision: 1, status: 'current' })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const bar = panel.getByRole('progressbar', { name: '更新下载进度' })
  const newer = { status: 'downloading', version: '0.1.5', cached }
  await publish({ revision: 2, ...newer, downloaded_bytes: 1024, total_bytes: 4096 })
  await expect(bar).toHaveAttribute('value', '1024')
  await expect(bar).toHaveAttribute('max', '4096')
  await expect(panel.getByText('25% · 1.0 KiB / 4.0 KiB')).toBeVisible()
  await expect(panel.getByText('正在下载版本 0.1.5…')).toBeVisible()
  const install = panel.getByRole('button', { name: '安装 0.1.4' })
  await expect(install).toBeEnabled()
  await expect(panel.getByRole('button', { name: '安装 0.1.5' })).toBeHidden()

  await publish({ revision: 3, ...newer, downloaded_bytes: 2048, total_bytes: null })
  await expect(bar).not.toHaveAttribute('value')
  await expect(panel.getByText('已下载 2.0 KiB')).toBeVisible()
  await publish({ revision: 4, status: 'verifying', version: '0.1.5', cached })
  await expect(bar).toBeHidden()
  await expect(panel.getByText('正在验证版本 0.1.5 的签名…')).toBeVisible()
  await expect(install).toBeEnabled()
  await install.click()
  await expect.poll(() => commands.at(-1)).toEqual({ command: 'install_app_update', args: { version: '0.1.4' } })

  await publish({ revision: 5, status: 'installing', version: '0.1.4' })
  await expect(panel.getByText('正在安装 0.1.4…')).toBeVisible()
  await publish({ revision: 6, status: 'installed', version: '0.1.4' })
  await expect(panel.getByText('当前运行版本 0.1.3')).toBeVisible()
  await expect(panel.getByText('已安装 0.1.4，重启后生效。')).toBeVisible()
  await panel.getByRole('button', { name: '重新启动' }).click()
  await expect.poll(() => commands.map(entry => entry.command)).toEqual(['install_app_update', 'restart_after_update'])

  await publish({ revision: 7, status: 'disabled' })
  await expect(panel.getByText('当前安装包未配置更新源。')).toBeVisible()
  await expect(panel.getByText('当前运行版本 0.1.3')).toBeVisible()
})
