import { invoke, isTauri } from '@tauri-apps/api/core'
import { currentMonitor, getCurrentWindow, LogicalSize, PhysicalPosition, primaryMonitor } from '@tauri-apps/api/window'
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

export type WatchlistSize = { width?: number; maxHeight?: number }
export type WindowSize = { width: number; height: number; scale: number }
export type FittedWindow = WindowSize & { minWidth: number; minHeight: number; maxWidth?: number; maxHeight?: number }

export async function fitWindowHeight(compact: boolean, listHeight: number | undefined, saved: WatchlistSize,
  minimumFit: number, resetWidth: boolean): Promise<FittedWindow> {
  const window = getCurrentWindow()
  const [inner, outer, scale, monitor] = await Promise.all([
    window.innerSize(), window.outerSize(), window.scaleFactor(),
    listHeight === undefined ? null : currentMonitor().then(monitor => monitor ?? primaryMonitor()),
  ])
  // Tauri sets the inner size, while the screen limit includes the native frame.
  const frameHeight = Math.max(0, outer.height - inner.height)
  const frameWidth = Math.max(0, outer.width - inner.width)
  const maxHeight = monitor ? Math.max(1, Math.floor((monitor.workArea.size.height - frameHeight) / scale)) : undefined
  const maxWidth = monitor ? Math.max(1, Math.floor((monitor.workArea.size.width - frameWidth) / scale)) : undefined
  const defaultHeight = monitor ? Math.floor((monitor.size.height * 0.7 - frameHeight) / scale) : Infinity
  const minHeight = Math.min(listHeight === undefined ? 260 : 80, maxHeight ?? Infinity)
  const minWidth = Math.min(compact ? 230 : 290, maxWidth ?? Infinity)
  const preferredWidth = saved.width ?? (resetWidth || listHeight !== undefined ? (compact ? 230 : 390) : inner.width / scale)
  const width = Math.max(minWidth, Math.min(preferredWidth, maxWidth ?? Infinity))
  const heightLimit = Math.max(minimumFit, saved.maxHeight ?? defaultHeight)
  const height = Math.max(minHeight, Math.min(listHeight ?? 510, heightLimit, maxHeight ?? Infinity))
  const constraints = { minWidth, minHeight, maxWidth, maxHeight }
  const constraintKey = JSON.stringify(constraints)
  if (constraintKey !== appliedSizeConstraints) {
    await window.setSizeConstraints(constraints)
    appliedSizeConstraints = constraintKey
  }
  const fitted = { width: Math.round(width * scale), height: Math.round(height * scale), scale, ...constraints }
  if (fitted.width !== inner.width || fitted.height !== inner.height) {
    await window.setSize(new LogicalSize(width, height))
  }
  return fitted
}

export async function resizeWatchlistFromEdge(edge: 'left' | 'right' | 'bottom', start: FittedWindow, delta: number,
  position?: PhysicalPosition): Promise<WindowSize> {
  const window = getCurrentWindow()
  const scale = start.scale
  const width = edge === 'bottom' ? start.width / start.scale
    : Math.max(start.minWidth, Math.min(start.maxWidth ?? Infinity, Math.round(start.width / scale + (edge === 'left' ? -delta : delta))))
  const height = edge === 'bottom'
    ? Math.max(start.minHeight, Math.min(start.maxHeight ?? Infinity, Math.round(start.height / scale + delta))) : start.height / scale
  await window.setSize(new LogicalSize(width, height))
  const size = { width: Math.round(width * scale), height: Math.round(height * scale), scale }
  if (edge === 'left' && position) {
    await window.setPosition(new PhysicalPosition(position.x + start.width - size.width, position.y))
  }
  return size
}

export function listenWindowMoved(handler: () => void) {
  return isTauri() ? getCurrentWindow().onMoved(handler) : Promise.resolve(() => {})
}

type TrayAction = 'show' | 'settings' | 'watchlist' | 'watchlist-focused' | 'watchlist-toggle' | 'login'

export function listenTray(handler: (action: TrayAction) => void) {
  return isTauri() ? listen<TrayAction>('tray-action', ({ payload }) => handler(payload)) : Promise.resolve(() => {})
}
