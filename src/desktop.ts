import { invoke, isTauri } from '@tauri-apps/api/core'
import { currentMonitor, getCurrentWindow, LogicalSize, primaryMonitor } from '@tauri-apps/api/window'
import { listen } from '@tauri-apps/api/event'

export { isTauri }

export function desktopCommand<T>(command: string, args?: Record<string, unknown>): Promise<T | undefined> {
  return isTauri() ? invoke<T>(command, args) : Promise.resolve(undefined)
}

export function windowAction(...[action, value]: ['setAlwaysOnTop', boolean] | ['minimize' | 'close']) {
  if (!isTauri()) return Promise.resolve()
  const window = getCurrentWindow()
  return action === 'setAlwaysOnTop' ? window.setAlwaysOnTop(value) : window[action]()
}

export async function setWindowLayout(compact: boolean) {
  const window = getCurrentWindow()
  await window.setDecorations(!compact)
  await window.setShadow(!compact)
  if (!compact) await desktopCommand('hide_window_caption')
}

let appliedSizeConstraints = ''

export async function fitWindowHeight(compact: boolean, listHeight: number | undefined, resetWidth: boolean) {
  const window = getCurrentWindow()
  const [inner, outer, scale, monitor] = await Promise.all([
    window.innerSize(), window.outerSize(), window.scaleFactor(),
    listHeight === undefined ? null : currentMonitor().then(monitor => monitor ?? primaryMonitor()),
  ])
  // Tauri sets the inner size, while the screen limit includes the native frame.
  const frameHeight = Math.max(0, outer.height - inner.height)
  const maxHeight = monitor ? Math.max(1, Math.floor((monitor.size.height * 0.7 - frameHeight) / scale)) : undefined
  const minHeight = Math.min(listHeight === undefined ? 260 : 80, maxHeight ?? Infinity)
  const minWidth = compact ? 230 : 290
  const width = resetWidth ? (compact ? 230 : 390) : inner.width / scale
  const height = Math.max(minHeight, Math.min(listHeight ?? 510, maxHeight ?? Infinity))
  const constraints = { minWidth, minHeight, maxHeight }
  const constraintKey = JSON.stringify(constraints)
  if (constraintKey !== appliedSizeConstraints) {
    await window.setSizeConstraints(constraints)
    appliedSizeConstraints = constraintKey
  }
  if (Math.round(width * scale) !== inner.width || Math.round(height * scale) !== inner.height) {
    await window.setSize(new LogicalSize(width, height))
  }
}

export function listenWindowMoved(handler: () => void) {
  return isTauri() ? getCurrentWindow().onMoved(handler) : Promise.resolve(() => {})
}

type TrayAction = 'show' | 'settings' | 'watchlist' | 'watchlist-focused' | 'watchlist-toggle' | 'login'

export function listenTray(handler: (action: TrayAction) => void) {
  return isTauri() ? listen<TrayAction>('tray-action', ({ payload }) => handler(payload)) : Promise.resolve(() => {})
}
