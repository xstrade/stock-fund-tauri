import { expect, test } from '@playwright/test'

test('后台下载状态可回读，安装和重启需要用户操作', async ({ page }) => {
  const commands: Array<{ command: string; args?: Record<string, unknown> }> = []
  await page.route('https://**/*', route => route.abort())
  await page.exposeFunction('recordUpdateCommand', (command: string, args?: Record<string, unknown>) => {
    commands.push({ command, args })
  })
  await page.addInitScript(() => {
    const callbacks = new Map<number, (event: unknown) => void>()
    const listeners = new Map<string, number>()
    const fixture = {
      isTauri: true,
      publishUpdate(payload: unknown) {
        callbacks.get(listeners.get('app-update-status')!)?.({ payload })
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
          if (command === 'app_update_status') {
            // Simulate the native startup download completing before the listener was registered.
            return { revision: 4, status: 'ready', version: '0.1.3', notes: '本地样本' }
          }
          if (['check_app_update', 'install_app_update', 'restart_after_update'].includes(command)) {
            await (window as unknown as { recordUpdateCommand: (cmd: string, args?: Record<string, unknown>) => Promise<void> })
              .recordUpdateCommand(command, args)
          }
        },
      },
    }
    Object.assign(window, fixture)
  })

  await page.goto('/')
  const panel = page.getByRole('region', { name: '应用更新' })
  const install = panel.getByRole('button', { name: '安装更新' })
  await expect(panel.getByText('版本 0.1.3 已下载')).toBeVisible()
  expect(commands).toEqual([])

  await page.evaluate(() => {
    const fixture = window as unknown as { publishUpdate: (payload: unknown) => void }
    fixture.publishUpdate({ revision: 3, status: 'downloading', version: '0.1.3' })
  })
  await expect(install).toBeVisible()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await panel.getByRole('button', { name: '检查更新' }).click()
  await expect.poll(() => commands.map(entry => entry.command)).toEqual(['check_app_update'])

  await page.evaluate(() => {
    const fixture = window as unknown as { publishUpdate: (payload: unknown) => void }
    fixture.publishUpdate({ revision: 5, status: 'error', message: '更新包验签失败' })
  })
  await expect(install).toBeHidden()
  await expect(panel.getByText('更新包验签失败')).toBeVisible()
  await page.evaluate(() => {
    const fixture = window as unknown as { publishUpdate: (payload: unknown) => void }
    fixture.publishUpdate({ revision: 6, status: 'ready', version: '0.1.4', error: '更高版本验签失败' })
  })
  await expect(panel.getByText('更高版本验签失败')).toBeVisible()
  await install.click()
  await expect.poll(() => commands.at(-1)).toEqual({
    command: 'install_app_update', args: { version: '0.1.4' },
  })

  await page.evaluate(() => {
    const fixture = window as unknown as { publishUpdate: (payload: unknown) => void }
    fixture.publishUpdate({ revision: 7, status: 'installed' })
  })
  await panel.getByRole('button', { name: '重新启动' }).click()
  await expect.poll(() => commands.map(entry => entry.command)).toEqual([
    'check_app_update', 'install_app_update', 'restart_after_update',
  ])
})
