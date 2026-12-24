<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { PhysicalPosition } from '@tauri-apps/api/window'
import {
  PhArrowLineUp, PhChartLineUp, PhDotsSix, PhGearSix,
  PhKeyReturn, PhListBullets, PhMagnifyingGlass, PhPushPin, PhTrash, PhX,
} from '@phosphor-icons/vue'
import { desktopCommand, fitWindowHeight, isTauri, listenTray, listenWindowMoved, resizeWatchlistFromEdge, setWindowLayout, windowAction } from './desktop'
import type { FittedWindow, WindowSize } from './desktop'
import GroupTabs from './GroupTabs.vue'
import { normalizeShortcut, shortcutFromEvent } from './shortcuts'
import { useTrayIcon } from './trayIcon'
import WatchlistSparkline from './WatchlistSparkline.vue'
import UpdatePanel from './UpdatePanel.vue'
import appLogo from './icons/app-logo.svg'
import {
  addSymbol, applyQuotes, createGroup, deleteGroup, deleteSymbol, demo, isDefaultGroup,
  loadGroups, loadQuotes, login, renameGroup, saveDemoGroups, searchSymbols, sessionScope, sortSymbols, symbolKey,
} from './market'
import type { GroupId, Session, Stock, WatchlistGroup } from './market'

type Panel = 'startup' | 'login' | 'list' | 'settings'
type GroupEdit = { kind: 'create' } | { kind: 'rename' | 'delete'; group: WatchlistGroup }
type LegacySettings = {
  config?: { stockView?: unknown; startToTop?: unknown; viewTransparency?: unknown }
  shortcutKey?: { windowShow?: { switch?: unknown; keyPad?: unknown } }
}

const defaults = {
  compact: false, pinned: false, backgroundOpacity: 95, textOpacity: 100,
  shortcut: 'Alt+Z', previousGroupShortcut: '', nextGroupShortcut: '',
}
const shortcutFields = [
  ['shortcut', '唤出自选页面'],
  ['previousGroupShortcut', '向左切换分组'],
  ['nextGroupShortcut', '向右切换分组'],
] as const
type ShortcutField = typeof shortcutFields[number][0]

function isShortcutField(value: unknown): value is ShortcutField {
  return shortcutFields.some(([field]) => field === value)
}

function normalizeOpacity(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value))) : fallback
}

function readSettings(): typeof defaults {
  try {
    const saved: (Partial<typeof defaults> & { opacity?: unknown }) | null =
      JSON.parse(localStorage.getItem('desktop-settings') || '{}')
    const { opacity, ...stored } = saved ?? {}
    return {
      ...defaults, ...stored,
      backgroundOpacity: normalizeOpacity(stored.backgroundOpacity, normalizeOpacity(opacity, defaults.backgroundOpacity)),
      textOpacity: normalizeOpacity(stored.textOpacity, normalizeOpacity(opacity, defaults.textOpacity)),
    }
  } catch {
    return { ...defaults }
  }
}
const settings = ref(readSettings())
const settingsDraft = ref({ ...settings.value })
const {
  preference: trayIcon, preview: trayIconPreview, pending: trayIconPending,
  error: trayIconError, trayOptions, select: selectTrayIcon, upload: uploadTrayIcon,
} = useTrayIcon()
const activeShortcuts = computed(() => Object.fromEntries(shortcutFields.map(([field]) => [
  field, normalizeShortcut(settings.value[field]),
])))
const user = ref<Session | null>(null)
const skipRestoreKey = `skip-session-restore:${sessionScope}`
const groups = ref<WatchlistGroup[]>([])
const groupId = ref<GroupId | null>(null)
const group = computed(() => groups.value.find((item) => item.group_id === groupId.value))
const rows = computed(() => group.value?.position ?? [])
const selectedKey = ref('')
const selected = computed(() => rows.value.find((item) => symbolKey(item) === selectedKey.value))
const subscription = computed(() => rows.value.map(symbolKey).join(','))
const panel = ref<Panel>(demo ? 'list' : 'startup')
const listVisible = computed(() => panel.value === 'list' && !selected.value)
const compactList = computed(() => listVisible.value && settings.value.compact)
const marketHidden = computed(() => settings.value.backgroundOpacity === 0 && settings.value.textOpacity === 0)
const marketAppearance = computed(() => panel.value === 'list' ? {
  '--market-background-opacity': `${settings.value.backgroundOpacity}%`,
  '--market-text-opacity': `${settings.value.textOpacity}%`,
  opacity: marketHidden.value ? 0 : undefined,
} : undefined)
const shell = ref<HTMLElement | null>(null)
const toolbar = ref<HTMLElement | null>(null)
const groupDialog = ref<HTMLDialogElement | null>(null)
const groupManagerOpen = ref(false)
const groupEdit = ref<GroupEdit | null>(null)
const groupName = ref('')
const groupError = ref('')
const newGroupButton = ref<HTMLButtonElement | null>(null)
const groupNameInput = ref<HTMLInputElement | null>(null)
const cancelGroupEditButton = ref<HTMLButtonElement | null>(null)
const groupDialogTitle = computed(() => groupEdit.value?.kind === 'create' ? '新增分组'
  : groupEdit.value?.kind === 'rename' ? '重命名分组'
    : groupEdit.value?.kind === 'delete' ? '删除分组' : '管理分组')
const toolbarMenu = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
const watchlist = ref<HTMLElement | null>(null)
const watchlistBody = ref<HTMLElement | null>(null)
const watchlistResults = ref<HTMLElement | null>(null)
const watchlistScope = computed(() => demo ? 'watchlist:demo' : user.value
  ? `watchlist:${sessionScope}:${user.value.accountId}`
  : null)
const lastGroupKey = computed(() => watchlistScope.value && `${watchlistScope.value}:group`)
const scrollKey = computed(() => watchlistScope.value && groupId.value != null
  ? `${watchlistScope.value}:scroll:${groupId.value}`
  : null)
let alive = true
let pendingResize = Promise.resolve()
let resizeQueued = false
let appliedCompact: boolean | undefined
let fittedList = false
let fittedSize: FittedWindow | undefined
let fitting = false
let nativeResizeTimer: ReturnType<typeof setTimeout> | undefined
const windowSizeKey = 'watchlist-window-size'

function readWindowSize() {
  try {
    const saved = JSON.parse(localStorage.getItem(windowSizeKey) ?? '{}')
    const size = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
    return { normalWidth: size(saved?.normalWidth), compactWidth: size(saved?.compactWidth), maxHeight: size(saved?.maxHeight) }
  } catch {
    return {}
  }
}

const windowSize = readWindowSize()

function rememberWindowSize(start: WindowSize, size: WindowSize, compact: boolean, edge?: WindowEdge) {
  const { scale } = size
  if (!alive || !listVisible.value || compact !== compactList.value || scale !== start.scale) return
  const widthChanged = edge !== 'bottom' && Math.abs(start.width - size.width) > 1
  const heightChanged = (edge === undefined || edge === 'bottom') && Math.abs(start.height - size.height) > 1
  if (!widthChanged && !heightChanged) return
  if (widthChanged) windowSize[compact ? 'compactWidth' : 'normalWidth'] = Math.round(size.width / scale)
  if (heightChanged) windowSize.maxHeight = Math.round(size.height / scale)
  localStorage.setItem(windowSizeKey, JSON.stringify(windowSize))
}

function watchNativeResize(size: { width: number; height: number }) {
  if (!fittedSize || !listVisible.value || fitting || edgeDrag) return
  const start = fittedSize
  if (!nativeResizeTimer && Math.abs(start.width - size.width) <= 1 && Math.abs(start.height - size.height) <= 1) return
  const compact = compactList.value
  clearTimeout(nativeResizeTimer)
  const timer = setTimeout(async () => {
    try {
      const window = getCurrentWindow()
      const [size, scale] = await Promise.all([window.innerSize(), window.scaleFactor()])
      if (nativeResizeTimer === timer) rememberWindowSize(start, { ...size, scale }, compact)
    } catch (error) {
      console.warn('无法保存行情窗口尺寸', error)
    } finally {
      if (nativeResizeTimer === timer) {
        nativeResizeTimer = undefined
        queueWindowResize()
      }
    }
  }, 240)
  nativeResizeTimer = timer
}

type WindowEdge = 'left' | 'right' | 'bottom'
type EdgeDrag = {
  pointerId: number
  edge: WindowEdge
  origin: number
  start: FittedWindow
  compact: boolean
  position?: Promise<PhysicalPosition | undefined>
  delta: number
  appliedDelta: number
  size?: WindowSize
  pending?: Promise<void>
  ending?: boolean
}
let edgeDrag: EdgeDrag | undefined
let unlistenResized: (() => void) | undefined

function startEdgeDrag(event: PointerEvent, edge: WindowEdge) {
  if (event.button !== 0 || !fittedSize || fitting || edgeDrag || nativeResizeTimer) return
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  edgeDrag = {
    pointerId: event.pointerId, edge, start: fittedSize, compact: compactList.value,
    origin: edge === 'bottom' ? event.screenY : event.screenX,
    position: edge === 'left' ? getCurrentWindow().outerPosition().catch(() => undefined) : undefined,
    delta: 0, appliedDelta: 0,
  }
}

function moveEdgeDrag(event: PointerEvent) {
  const drag = edgeDrag
  if (!drag || drag.ending || drag.pointerId !== event.pointerId) return
  drag.delta = (drag.edge === 'bottom' ? event.screenY : event.screenX) - drag.origin
  drag.pending ??= applyEdgeDrag(drag).catch(error => console.warn('无法拖动行情窗口边缘', error))
    .finally(() => { drag.pending = undefined })
}

async function applyEdgeDrag(drag: EdgeDrag) {
  const position = await drag.position
  while (drag.appliedDelta !== drag.delta) {
    const delta = drag.delta
    drag.size = await resizeWatchlistFromEdge(drag.edge, drag.start, delta, position)
    drag.appliedDelta = delta
  }
}

async function finishEdgeDrag(event: PointerEvent) {
  const drag = edgeDrag
  if (!drag || drag.ending || drag.pointerId !== event.pointerId) return
  if (event.type === 'pointerup') moveEdgeDrag(event)
  drag.ending = true
  try {
    await drag.pending
    if (drag.size) rememberWindowSize(drag.start, drag.size, drag.compact, drag.edge)
  } catch (error) {
    console.warn('无法保存行情窗口尺寸', error)
  } finally {
    edgeDrag = undefined
    queueWindowResize()
  }
}

function queueWindowResize() {
  if (!isTauri() || resizeQueued || edgeDrag || (nativeResizeTimer && listVisible.value)) return
  resizeQueued = true
  pendingResize = pendingResize.then(async () => {
    resizeQueued = false
    if (!alive || edgeDrag || (nativeResizeTimer && listVisible.value)) return
    const compact = compactList.value
    const list = watchlist.value
    const layoutChanged = appliedCompact !== compact
    if (!list && !fittedList && !layoutChanged) return
    fitting = true
    try {
      if (layoutChanged) {
        appliedCompact = undefined
        await setWindowLayout(compact)
      }
      if (!alive || compact !== compactList.value || list !== watchlist.value) return
      const body = watchlistBody.value
      let listHeight: number | undefined
      let minimumFit = 0
      if (list && body && content.value && shell.value) {
        const bottomPadding = parseFloat(getComputedStyle(shell.value).paddingBottom)
        const chromeHeight = content.value.offsetTop + list.offsetTop + bottomPadding
        listHeight = chromeHeight + body.scrollHeight
        const empty = body.querySelector<HTMLElement>('.empty')
        if (empty) {
          const style = getComputedStyle(empty)
          minimumFit = chromeHeight + empty.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom)
        }
        if (toolbar.value && toolbarMenu.value) {
          listHeight = Math.max(listHeight, toolbar.value.offsetHeight + toolbarMenu.value.offsetHeight)
        }
        if (groupManagerOpen.value) minimumFit = Math.max(minimumFit, 260)
        listHeight = Math.max(listHeight, minimumFit)
      }
      fittedSize = await fitWindowHeight(compact, listHeight, list ? {
        width: compact ? windowSize.compactWidth : windowSize.normalWidth,
        maxHeight: windowSize.maxHeight,
      } : {}, minimumFit, layoutChanged)
      appliedCompact = compact
      fittedList = Boolean(list)
    } finally {
      fitting = false
    }
  }).catch(error => console.warn('无法调整行情窗口高度', error))
}

watch([compactList, toolbar, toolbarMenu, watchlist, watchlistBody, watchlistResults], ([, ...elements], _, onCleanup) => {
  if (!isTauri()) return
  const observer = new ResizeObserver(queueWindowResize)
  for (const element of elements) {
    if (element) observer.observe(element)
  }
  onCleanup(() => observer.disconnect())
  queueWindowResize()
}, { flush: 'post' })

watch(groupManagerOpen, queueWindowResize, { flush: 'post' })

watch([lastGroupKey, groupId], ([key, id]) => {
  if (key && id != null) localStorage.setItem(key, String(id))
})

watch([watchlist, scrollKey], async ([list, key], _, onCleanup) => {
  if (!list || !key) return
  const savedTop = Number(localStorage.getItem(key)) || 0
  let active = true
  onCleanup(() => { active = false })
  queueWindowResize()
  await pendingResize
  if (active) list.scrollTop = savedTop
}, { flush: 'post' })

function saveListScroll(event: Event) {
  const list = watchlist.value
  if (list && event.currentTarget === list && scrollKey.value) {
    localStorage.setItem(scrollKey.value, String(list.scrollTop))
  }
}

function toggleCompact() {
  settings.value.compact = !settings.value.compact
  localStorage.setItem('desktop-settings', JSON.stringify(settings.value))
}

function toggleWindowPin() {
  settings.value.pinned = !settings.value.pinned
  localStorage.setItem('desktop-settings', JSON.stringify(settings.value))
}
const form = ref({ account: '', password: '' })
const query = ref('')
const searchVisible = ref(false)
const searchInput = ref<HTMLInputElement | null>(null)
const searchButton = ref<HTMLButtonElement | null>(null)
const compactSearchInput = ref<HTMLInputElement | null>(null)
const compactSearchButton = ref<HTMLButtonElement | null>(null)
const toolbarMenuPosition = ref<number | null>(null)
let toolbarMenuOrigin: HTMLElement | null = null

async function toggleSearch() {
  searchVisible.value = !searchVisible.value
  if (searchVisible.value) {
    await nextTick()
    const input = compactList.value ? compactSearchInput.value : searchInput.value
    input?.focus()
  } else {
    query.value = ''
    results.value = []
    status.value = ''
    await nextTick()
    const button = compactList.value ? compactSearchButton.value : searchButton.value
    button?.focus()
  }
}

async function openToolbarMenu(event: MouseEvent | KeyboardEvent) {
  if (!toolbar.value || panel.value === 'startup' || event.target instanceof HTMLInputElement) return
  event.preventDefault()
  const active = document.activeElement
  if (toolbarMenu.value === null) {
    toolbarMenuOrigin = active instanceof HTMLElement && toolbar.value.contains(active) ? active : toolbar.value
  }
  toolbarMenuPosition.value = event instanceof MouseEvent
    ? event.clientX - toolbar.value.getBoundingClientRect().left : toolbar.value.clientWidth
  await nextTick()
  toolbarMenu.value?.querySelector('button')?.focus()
}

function handleToolbarKeydown(event: KeyboardEvent) {
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openToolbarMenu(event)
}

function closeToolbarMenu(restoreFocus = false) {
  toolbarMenuPosition.value = null
  if (restoreFocus) toolbarMenuOrigin?.focus()
  toolbarMenuOrigin = null
}

function dismissToolbarMenuOutside(event: PointerEvent | FocusEvent) {
  if (toolbarMenuPosition.value !== null && event.target instanceof Node && !toolbarMenu.value?.contains(event.target)) {
    closeToolbarMenu()
  }
}

watch([panel, compactList], () => closeToolbarMenu())
const results = ref<Stock[]>([])
const watchedKeys = computed(() => new Set(rows.value.map(symbolKey)))
const isWatched = (row: Stock) => watchedKeys.value.has(symbolKey(row))
const status = ref('')
const quoteStatus = ref('')
const busy = ref(false)
let unlisten: (() => void) | undefined
let unlistenMoved: (() => void) | undefined

function expired(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  return code === '001' || code === '002'
}

function errorMessage(error: unknown) {
  return (error as { message?: string } | null)?.message || String(error)
}

async function report(error: unknown) {
  if (user.value && expired(error)) await signOut()

  status.value = errorMessage(error)
}

watch(() => panel.value === 'list' && marketHidden.value, (hidden) => {
  if (hidden) windowAction('close').catch(report)
}, { immediate: true })

let pinUpdate = Promise.resolve()
watch(() => panel.value === 'list' && settings.value.pinned, (pinned) => {
  pinUpdate = pinUpdate.then(() => windowAction('setAlwaysOnTop', pinned)).catch(report)
}, { immediate: true })

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  status.value = ''
  try {
    await action()
  } catch (error) {
    await report(error)
  } finally {
    busy.value = false
  }
}

async function refresh() {
  const incoming = await loadGroups(user.value)
  if (!demo) {
    const previousQuotes = new Map(groups.value.flatMap((entry) => entry.position ?? [])
      .filter((row) => 'price' in row || 'zdf' in row)
      .map((row) => [symbolKey(row), { price: row.price, zdf: row.zdf, metrics: row.metrics }]))
    for (const entry of incoming) {
      if (entry.position) entry.position = applyQuotes(entry.position, previousQuotes)
    }
  }
  groups.value = incoming
  if (!group.value) {
    const previous = lastGroupKey.value && localStorage.getItem(lastGroupKey.value)
    const saved = groups.value.find((item) => String(item.group_id) === previous)
    groupId.value = (saved ?? groups.value[0])?.group_id ?? null
  }
}

function openGroupManager() {
  editGroup(null)
  groupDialog.value?.showModal()
  groupManagerOpen.value = true
}

function closeGroupManager() {
  groupDialog.value?.close()
  groupManagerOpen.value = false
}

watch(listVisible, (visible) => {
  if (!visible) closeGroupManager()
})

function editGroup(edit: GroupEdit | null) {
  groupEdit.value = edit
  groupName.value = edit?.kind === 'rename' ? edit.group.group_name : ''
  groupError.value = ''
  void nextTick(() => {
    if (edit?.kind === 'delete') cancelGroupEditButton.value?.focus()
    else if (edit) groupNameInput.value?.select()
    else newGroupButton.value?.focus()
  })
}

function cancelGroupEdit() {
  if (busy.value) return
  if (groupEdit.value) editGroup(null)
  else closeGroupManager()
}

function submitGroupEdit() {
  const edit = groupEdit.value
  if (!edit) return
  return run(async () => {
    groupError.value = ''
    const name = groupName.value.trim()
    const target = edit.kind === 'create' ? null : edit.group
    try {
      if (target && isDefaultGroup(target)) throw new Error('默认分组不能重命名或删除')
      if (edit.kind !== 'delete') {
        if (!name) throw new Error('请输入分组名称')
        if (groups.value.some(item => item.group_id !== target?.group_id && item.group_name === name)) {
          throw new Error('分组名称已存在')
        }
      }

      let nextGroups = groups.value
      let nextId = groupId.value
      if (edit.kind === 'create') {
        const created = demo ? { group_id: crypto.randomUUID() } : await createGroup(user.value, name)
        if (created?.group_id == null) {
          closeGroupManager()
          await refresh()
          groupId.value = groups.value.find(item => item.group_name === name)?.group_id ?? groupId.value
          return
        }
        nextId = created.group_id
        nextGroups = [...groups.value, { group_id: nextId, group_name: name, isDefault: created.group_default, position: [] }]
      } else if (edit.kind === 'rename') {
        if (name !== edit.group.group_name) {
          if (!demo) await renameGroup(user.value, edit.group.group_id, name)
          nextGroups = groups.value.map(item => item.group_id === edit.group.group_id ? { ...item, group_name: name } : item)
        }
      } else {
        if (!demo) await deleteGroup(user.value, edit.group.group_id)
        const index = groups.value.findIndex(item => item.group_id === edit.group.group_id)
        nextGroups = groups.value.filter(item => item.group_id !== edit.group.group_id)
        if (nextId === edit.group.group_id) nextId = (nextGroups[index] ?? nextGroups[index - 1])?.group_id ?? null
      }
      if (demo) saveDemoGroups(nextGroups)
      groups.value = nextGroups
      groupId.value = nextId
      closeGroupManager()
    } catch (error) {
      if (expired(error) || !groupManagerOpen.value) throw error
      groupError.value = errorMessage(error)
    }
  })
}

async function submitLogin() {
  await run(async () => {
    user.value = await login(form.value.account, form.value.password)
    try {
      await refresh()
      panel.value = 'list'
      try {
        await desktopCommand('save_session', { scope: sessionScope, session: user.value })
        localStorage.removeItem(skipRestoreKey)
      } catch (error) {
        await report(error)
      }
    } catch (error) {
      user.value = null
      throw error
    } finally {
      form.value.password = ''
    }
  })
}

async function restoreSession() {
  try {
    const saved = localStorage.getItem(skipRestoreKey)
      ? null
      : await desktopCommand<Session | null>('load_session', { scope: sessionScope })
    if (saved) {
      user.value = saved
      await refresh()
      panel.value = 'list'
      return
    }
  } catch (error) {
    await report(error)
    user.value = null
  }
  panel.value = 'login'
}

async function signOut() {
  user.value = null
  groups.value = []
  groupId.value = null
  selectedKey.value = ''
  results.value = []
  query.value = ''
  panel.value = 'login'
  localStorage.setItem(skipRestoreKey, '1')
  await desktopCommand('clear_session', { scope: sessionScope }).catch((error) => {
    status.value = String(error)
  })
}

async function search() {
  await run(async () => {
    results.value = []
    const term = query.value.trim()
    if (!term) return
    const matches = await searchSymbols(term)
    if (!searchVisible.value || query.value.trim() !== term) return
    results.value = matches
    if (!results.value.length) status.value = '没有匹配的股票'
  })
}

async function modify(action: 'add' | 'pin' | 'delete', row: Stock) {
  const current = group.value
  if (!current) return
  await run(async () => {
    const remaining = current.position.filter((item) => symbolKey(item) !== symbolKey(row))
    if (action === 'add' && remaining.length !== current.position.length) return
    const ordered = action === 'add' ? [...remaining, row] : action === 'pin' ? [row, ...remaining] : remaining
    if (demo) {
      current.position = ordered
      saveDemoGroups(groups.value)
    } else {
      if (action === 'add') {
        await addSymbol(user.value, {
          group_id: current.group_id, info_type: 1,
          info_name: row.info_name, info_code: row.info_code,
          info_market: row.info_market, stock_type: row.stock_type,
        })
      } else if (action === 'pin') {
        await sortSymbols(user.value, current.group_id, ordered.map((item) => item.info_id))
      } else {
        await deleteSymbol(user.value, current.group_id, row.info_id)
      }
      await refresh()
    }
    if (action === 'add') {
      results.value = []
      query.value = ''
    }
  })
}

function openSettings() {
  if (panel.value === 'settings') return
  settingsDraft.value = { ...settings.value }
  status.value = ''
  panel.value = 'settings'
}

function leaveSettings() {
  if (panel.value === 'settings') status.value = ''
  panel.value = demo || user.value ? 'list' : 'login'
}

function showWatchlist() {
  if (panel.value === 'startup') return
  selectedKey.value = ''
  if (marketHidden.value && (demo || user.value)) openSettings()
  else leaveSettings()
}

function recordShortcut(event: KeyboardEvent, field: ShortcutField) {
  if (event.key === 'Tab' || event.repeat) return
  const shortcut = shortcutFromEvent(event)
  if (!shortcut || !shortcut.includes('+')) return
  event.preventDefault()
  settingsDraft.value[field] = shortcut
}

function handleKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || groupManagerOpen.value) return
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return
  if (event.key === 'Escape') {
    if (toolbarMenuPosition.value !== null || searchVisible.value || panel.value !== 'list') return
    if (selectedKey.value || compactList.value) {
      event.preventDefault()
      if (settings.value.compact) {
        selectedKey.value = ''
        windowAction('close').catch(report)
      } else {
        selectedKey.value = ''
      }
    }
    return
  }
  const shortcut = shortcutFromEvent(event)
  if (!shortcut) return
  if (!isTauri() && shortcut === activeShortcuts.value.shortcut) {
    event.preventDefault()
    showWatchlist()
    return
  }
  if (!listVisible.value || busy.value || groups.value.length < 2) return
  if (!shortcut.includes('+') && target?.closest('select')) return
  const direction = shortcut === activeShortcuts.value.previousGroupShortcut ? -1
    : shortcut === activeShortcuts.value.nextGroupShortcut ? 1 : 0
  if (!direction || !group.value) return
  const index = groups.value.indexOf(group.value)
  if (index < 0) return
  event.preventDefault()
  const count = groups.value.length
  groupId.value = groups.value[(index + direction + count) % count].group_id
}

async function importSettings(event: Event) {
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return
  const file = input.files?.[0]
  if (!file) return
  try {
    if (file.size > 1024 * 1024) throw new Error('配置文件过大')
    const old: LegacySettings | null = JSON.parse(await file.text())
    if (!old?.config || typeof old.config !== 'object') throw new Error('无法识别旧版配置')
    const shortcut = old.shortcutKey?.windowShow
    settingsDraft.value = {
      ...settingsDraft.value,
      compact: old.config.stockView === 'simple',
      pinned: old.config.startToTop === true,
      backgroundOpacity: normalizeOpacity(old.config.viewTransparency, defaults.backgroundOpacity),
      textOpacity: defaults.textOpacity,
      shortcut: shortcut?.switch === false ? '' :
        typeof shortcut?.keyPad === 'string' ? shortcut.keyPad.replace(/\s*\+\s*/g, '+') : defaults.shortcut,
    }
    status.value = '已读取旧版设置，请确认后保存'
  } catch (error) {
    report(error)
  } finally {
    input.value = ''
  }
}

function saveSettings() {
  return run(async () => {
    const next = {
      ...settingsDraft.value,
      backgroundOpacity: normalizeOpacity(settingsDraft.value.backgroundOpacity, defaults.backgroundOpacity),
      textOpacity: normalizeOpacity(settingsDraft.value.textOpacity, defaults.textOpacity),
    }
    const assigned = new Set<string>()
    for (const [field, label] of shortcutFields) {
      const shortcut = normalizeShortcut(next[field])
      if (shortcut === null) throw new Error(`「${label}」的快捷键格式不正确`)
      if (shortcut && assigned.has(shortcut)) throw new Error('三个快捷键不能重复')
      if (shortcut) assigned.add(shortcut)
      next[field] = shortcut
    }
    await desktopCommand('set_shortcut', { shortcut: next.shortcut || null })
    settings.value = next
    localStorage.setItem('desktop-settings', JSON.stringify(settings.value))
    leaveSettings()
  })
}

watch([groupId, subscription, user], ([, symbols, account], _, onCleanup) => {
  quoteStatus.value = ''
  if (demo || !symbols || !account) return
  const controller = new AbortController()
  const requested = symbols.split(',')
  let timer: ReturnType<typeof setTimeout> | undefined
  async function poll() {
    try {
      const quotes = await loadQuotes(requested, controller.signal)
      if (controller.signal.aborted) return
      const current = group.value
      if (current) current.position = applyQuotes(current.position, quotes)
      quoteStatus.value = ''
    } catch (error) {
      if (!controller.signal.aborted) quoteStatus.value = errorMessage(error)
    }
    if (!controller.signal.aborted) timer = setTimeout(poll, 15_000)
  }
  onCleanup(() => {
    controller.abort()
    clearTimeout(timer)
  })
  poll()
})

watch(() => rows.value.slice(0, 5).map((item) => {
  return `${item.info_name} ${item.price ?? '–'} ${item.zdf == null ? '–' : item.zdf + '%'}`
}).join('\n'), (tooltip) => {
  desktopCommand('update_tray', { tooltip: tooltip || '盯盘管家' }).catch(report)
}, { immediate: true })

onMounted(async () => {
  const cleanup = await listenTray((action) => {
    if (action === 'settings' || (action === 'show' && panel.value === 'list' && marketHidden.value)) openSettings()
    if (action === 'watchlist' || action === 'watchlist-focused' || action === 'watchlist-toggle') {
      const input = document.activeElement
      const field = (action === 'watchlist-focused' || action === 'watchlist-toggle') && input instanceof HTMLElement && input.dataset.shortcutField
      if (isShortcutField(field)) settingsDraft.value[field] = activeShortcuts.value.shortcut ?? ''
      else if (action === 'watchlist-toggle') windowAction('close').catch(report)
      else showWatchlist()
    }
    if (action === 'login') {
      if (demo) status.value = '离线样本无需登录'
      else if (!busy.value && panel.value !== 'startup') run(signOut)
    }
  }).catch((error) => { report(error); return () => {} })
  if (!alive) {
    cleanup()
    return
  }
  unlisten = cleanup
  window.addEventListener('focus', refreshOnFocus)
  window.addEventListener('keydown', handleKeydown)
  window.addEventListener('pointerdown', dismissToolbarMenuOutside)
  window.addEventListener('focusin', dismissToolbarMenuOutside)
  await Promise.allSettled([
    listenWindowMoved(queueWindowResize).then(cleanup => {
      if (alive) unlistenMoved = cleanup
      else cleanup()
    }),
    isTauri() && getCurrentWindow().onResized(({ payload }) => watchNativeResize(payload)).then(cleanup => {
      if (alive) unlistenResized = cleanup
      else cleanup()
    }),
    desktopCommand('set_shortcut', { shortcut: activeShortcuts.value.shortcut || null }).catch(report),
    demo ? refresh().catch(report) : run(restoreSession),
  ])
})
function refreshOnFocus() {
  if (!demo && user.value && panel.value === 'list') run(refresh)
}

onUnmounted(() => {
  alive = false
  unlisten?.()
  unlistenMoved?.()
  unlistenResized?.()
  clearTimeout(nativeResizeTimer)
  window.removeEventListener('focus', refreshOnFocus)
  window.removeEventListener('keydown', handleKeydown)
  window.removeEventListener('pointerdown', dismissToolbarMenuOutside)
  window.removeEventListener('focusin', dismissToolbarMenuOutside)
})

const quoteNumber = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
const compactQuoteNumber = new Intl.NumberFormat('zh-CN', { useGrouping: false, maximumFractionDigits: 4 })
const percentNumber = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
type QuoteValue = number | string | null | undefined
const hasQuote = (value: QuoteValue): value is number | string => value != null && value !== '' && Number.isFinite(Number(value))
const formatPrice = (value: QuoteValue) => hasQuote(value)
  ? (compactList.value ? compactQuoteNumber : quoteNumber).format(Number(value))
  : '–'
const formatChange = (value: QuoteValue) => hasQuote(value) ? `${Number(value) > 0 ? '+' : ''}${percentNumber.format(Number(value))}%` : '–'

const StockChart = defineAsyncComponent(() => import('./StockChart.vue'))
</script>

<template>
  <div ref="shell" class="shell" :class="{ compact: compactList }"
    :data-market="panel === 'list' ? '' : undefined" :style="marketAppearance">
    <div v-if="panel !== 'list'" class="shell-glow" aria-hidden="true"></div>
    <header ref="toolbar" class="toolbar" aria-label="应用工具栏" tabindex="0" title="右键打开菜单" @contextmenu="openToolbarMenu" @keydown="handleToolbarKeydown">
      <template v-if="compactList">
        <form v-if="searchVisible" class="compact-search" @submit.prevent="search" @keydown.esc.prevent="toggleSearch">
          <input ref="compactSearchInput" v-model="query" aria-label="股票名称或代码" placeholder="股票名称或代码">
          <button class="icon-button" :disabled="busy" aria-label="搜索" title="搜索"><PhMagnifyingGlass aria-hidden="true" /></button>
          <button type="button" class="cancel-compact-search" aria-label="取消搜索" @click="toggleSearch">取消</button>
        </form>
        <template v-else>
          <div class="window-drag-handle" data-tauri-drag-region title="拖动窗口"><PhDotsSix :size="18" aria-hidden="true" /></div>
          <button ref="compactSearchButton" type="button" class="icon-button" :disabled="!group" aria-label="搜索股票" title="搜索股票" @click="toggleSearch"><PhMagnifyingGlass aria-hidden="true" /></button>
          <button type="button" class="icon-button" :aria-pressed="settings.pinned" :disabled="busy" aria-label="窗口置顶" title="窗口置顶" @click="toggleWindowPin"><PhPushPin :weight="settings.pinned ? 'fill' : 'regular'" aria-hidden="true" /></button>
        </template>
        <button type="button" class="icon-button compact-close" aria-label="隐藏到托盘" title="快速隐藏（Esc）" @click="windowAction('close').catch(report)"><PhX aria-hidden="true" /></button>
      </template>
      <template v-else>
        <img class="brand-logo" :src="appLogo" alt="盯盘管家">
        <div class="toolbar-actions">
          <button v-if="listVisible" type="button" class="layout-button" aria-label="精简模式" aria-pressed="false" @click="toggleCompact">精简</button>
          <span v-if="demo" class="mode">离线样本</span>
          <button v-if="listVisible" ref="searchButton" type="button" class="icon-button" :aria-expanded="searchVisible" :disabled="!group" aria-label="搜索股票" title="搜索股票" @click="toggleSearch"><PhMagnifyingGlass aria-hidden="true" /></button>
          <button v-if="panel !== 'settings'" type="button" class="icon-button" :disabled="panel === 'startup'" aria-label="设置" title="应用设置" @click="openSettings"><PhGearSix aria-hidden="true" /></button>
        </div>
      </template>
      <div v-if="toolbarMenuPosition !== null" ref="toolbarMenu" class="toolbar-menu" role="group" aria-label="窗口操作"
        :style="{ '--toolbar-menu-x': `${toolbarMenuPosition}px` }" @keydown.esc.prevent.stop="closeToolbarMenu(true)">
        <button v-if="compactList" type="button" @click="toggleCompact">退出精简模式</button>
        <button type="button" @click="closeToolbarMenu(); openSettings()">应用设置</button>
        <button v-if="compactList" type="button" @click="closeToolbarMenu(true); windowAction('minimize').catch(report)">最小化</button>
      </div>
    </header>

    <div v-if="listVisible" class="group-bar">
      <GroupTabs :groups="groups" :selected="groupId" :busy="busy" :compact="compactList" @select="groupId = $event" />
      <button type="button" class="icon-button manage-groups" aria-label="管理分组" aria-haspopup="dialog" title="管理分组" :disabled="busy" @click="openGroupManager">
        <PhListBullets aria-hidden="true" />
      </button>
    </div>
    <dialog ref="groupDialog" class="group-dialog" aria-labelledby="group-dialog-title" @cancel.prevent="cancelGroupEdit">
      <h2 id="group-dialog-title">{{ groupDialogTitle }}</h2>
      <template v-if="!groupEdit">
        <ul v-if="groups.length" class="managed-groups">
          <li v-for="item in groups" :key="item.group_id">
            <span>{{ item.group_name }} <small v-if="isDefaultGroup(item)">默认</small></span>
            <template v-if="!isDefaultGroup(item)">
              <button type="button" :aria-label="`重命名${item.group_name}`" :disabled="busy" @click="editGroup({ kind: 'rename', group: item })">重命名</button>
              <button type="button" class="delete-group" :aria-label="`删除${item.group_name}`" :disabled="busy" @click="editGroup({ kind: 'delete', group: item })">删除</button>
            </template>
          </li>
        </ul>
        <div class="group-dialog-actions">
          <button type="button" :disabled="busy" @click="closeGroupManager">关闭</button>
          <button ref="newGroupButton" type="button" class="primary" :disabled="busy" @click="editGroup({ kind: 'create' })">新增分组</button>
        </div>
      </template>
      <form v-else @submit.prevent="submitGroupEdit">
        <p v-if="groupEdit.kind === 'delete'">确定删除「{{ groupEdit.group.group_name }}」及其中 {{ groupEdit.group.position.length }} 条自选？此操作无法撤销。</p>
        <label v-else>分组名称<input ref="groupNameInput" v-model="groupName" required maxlength="30" autocomplete="off" :readonly="busy"></label>
        <p v-if="groupError" class="delete-group" role="alert">{{ groupError }}</p>
        <div class="group-dialog-actions">
          <button ref="cancelGroupEditButton" type="button" :disabled="busy" @click="cancelGroupEdit">取消</button>
          <button v-if="groupEdit.kind === 'delete'" class="delete-group" :disabled="busy">确认删除</button>
          <button v-else class="primary" :disabled="busy">保存</button>
        </div>
      </form>
    </dialog>
    <main ref="content" class="content">
      <UpdatePanel :visible="panel === 'settings'" :show-notice="panel !== 'startup'" @open-settings="openSettings" />
      <p v-if="status" class="notice" role="status">{{ status }}</p>
      <p v-if="panel === 'startup'" class="notice panel-enter" role="status">正在恢复会话…</p>
      <form v-else-if="panel === 'login'" class="surface login panel-enter" @submit.prevent="submitLogin">
        <div class="panel-heading">
          <h1>登录盯盘管家</h1>
          <p class="muted">登录后查看你的自选股票。</p>
        </div>
        <label>账号<input v-model="form.account" required autocomplete="username"></label>
        <label>密码<input v-model="form.password" type="password" required autocomplete="current-password"></label>
        <button class="primary" :disabled="busy">{{ busy ? '正在登录…' : '登录' }}</button>
      </form>
      <form v-else-if="panel === 'settings'" class="surface settings panel-enter" @submit.prevent="saveSettings">
        <div class="panel-heading">
          <h1>应用设置</h1>
          <p class="stealth-tip"><strong>快速隐蔽</strong><span>按 <kbd>{{ settingsDraft.shortcut || '未设置快捷键' }}</kbd> 显示或隐藏窗口；精简模式下也可按 Esc 隐藏。</span></p>
        </div>
        <label class="setting-row"><span>精简列表</span><input v-model="settingsDraft.compact" type="checkbox"></label>
        <label class="setting-row"><span>行情窗口置顶</span><input v-model="settingsDraft.pinned" type="checkbox"></label>
        <div class="setting-row opacity-setting">
          <label for="background-opacity">背景不透明度</label>
          <input id="background-opacity" v-model.number="settingsDraft.backgroundOpacity" type="range" min="0" max="100">
          <span class="opacity-value">{{ settingsDraft.backgroundOpacity }}%</span>
        </div>
        <div class="setting-row opacity-setting">
          <label for="text-opacity">文字不透明度</label>
          <input id="text-opacity" v-model.number="settingsDraft.textOpacity" type="range" min="0" max="100">
          <span class="opacity-value">{{ settingsDraft.textOpacity }}%</span>
        </div>
        <p v-if="settingsDraft.backgroundOpacity === 0 && settingsDraft.textOpacity === 0" class="muted">两项均为 0% 时行情窗口会隐藏。可从托盘打开设置恢复。</p>
        <div class="tray-icon-settings">
          <label class="setting-row">
            <span>菜单栏图标</span>
            <img :src="trayIconPreview" alt="" width="20" height="20">
            <select :value="trayIcon.id" :disabled="trayIconPending" @change="selectTrayIcon">
              <option v-for="option in trayOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
              <option v-if="trayIcon.custom" value="custom">自定义图片</option>
            </select>
          </label>
          <label class="tray-icon-upload">上传图标<input type="file" accept="image/png,image/jpeg,image/webp" :disabled="trayIconPending" @change="uploadTrayIcon"></label>
          <p class="muted">切换后立即生效。支持 2 MB 以内的 PNG、JPEG、WebP。</p>
          <p v-if="trayIconError" class="notice" role="status">{{ trayIconError }}</p>
        </div>
        <label v-for="[field, label] in shortcutFields" :key="field" class="setting-row">
          <span>{{ label }}</span>
          <input v-model="settingsDraft[field]" :data-shortcut-field="field" placeholder="未设置" autocomplete="off" spellcheck="false" @keydown="recordShortcut($event, field)">
        </label>
        <p class="muted">点击输入框后按下组合键，或输入如 Alt+Z。留空可停用。唤出键用于全局显示 / 隐藏，分组键在自选页面生效。</p>
        <label class="import-settings">导入旧版设置<input type="file" accept=".json,application/json" @change="importSettings"></label>
        <div class="settings-actions">
          <button type="button" :disabled="busy" @click="leaveSettings">取消</button>
          <button class="primary" :disabled="busy">保存设置</button>
        </div>
      </form>
      <StockChart v-else-if="selected" :stock="selected" :initial-period="settings.compact ? 'intraday' : '1d'" @close="selectedKey = ''" />
      <section v-else ref="watchlist" class="watchlist" @scroll.passive="saveListScroll">
        <div ref="watchlistBody" class="watchlist-body">
          <form v-if="group && !compactList" v-show="searchVisible" class="search panel-enter" role="search" @submit.prevent="search" @keydown.esc.prevent="toggleSearch">
            <div class="search-field">
              <PhMagnifyingGlass :size="16" aria-hidden="true" />
              <input ref="searchInput" v-model="query" aria-label="股票名称或代码" placeholder="输入股票名称或代码" autocomplete="off">
              <button v-if="query" type="button" class="search-clear" aria-label="清空搜索" title="清空搜索" @click="query = ''; results = []; searchInput?.focus()"><PhX :size="14" aria-hidden="true" /></button>
              <kbd v-else aria-hidden="true"><PhKeyReturn :size="14" /></kbd>
            </div>
            <button class="search-submit" :disabled="busy || !query.trim()">{{ busy ? '搜索中…' : '搜索' }}</button>
          </form>
          <div v-if="searchVisible && results.length" class="search-results">
            <ul ref="watchlistResults" class="surface results panel-enter">
              <li v-for="item in results" :key="symbolKey(item)">
                <span class="result-name">{{ item.info_name }} <small>{{ item.info_code }}</small></span>
                <button :disabled="busy || isWatched(item)" @click="modify('add', item)">{{ isWatched(item) ? '已添加' : '添加' }}</button>
              </li>
            </ul>
          </div>
          <p v-if="quoteStatus" class="notice" role="status">{{ quoteStatus }}</p>
          <div v-if="!rows.length" class="surface empty panel-enter">
            <PhChartLineUp :size="36" weight="duotone" aria-hidden="true" />
            <strong>{{ group ? '暂无自选股票' : '暂无分组' }}</strong>
            <p>{{ group ? '搜索名称或代码，添加后在这里查看行情。' : '可在「管理分组」中创建分组。' }}</p>
            <button v-if="group && !searchVisible" type="button" class="empty-action" @click="toggleSearch">添加自选</button>
          </div>
          <div v-else class="surface quote-table">
            <ul class="quotes">
              <li v-for="(row, index) in rows" :key="symbolKey(row)" class="quote-row">
                <button class="stock" @click="selectedKey = symbolKey(row)">
                  <span class="stock-name" :title="row.info_name">{{ row.info_name }}</span>
                  <small v-if="!compactList">{{ row.info_code }}</small>
                </button>
                <WatchlistSparkline v-if="!compactList" :row="row" :user="user" :group-id="groupId" />
                <div class="quote-values">
                  <span class="quote-price">{{ formatPrice(row.price) }}</span>
                  <span class="quote-change" :class="{ down: Number(row.zdf) < 0, up: Number(row.zdf) > 0 }">{{ formatChange(row.zdf) }}</span>
                </div>
                <div v-if="!compactList" class="quote-actions">
                  <button :disabled="busy || index === 0" aria-label="置顶" title="置顶" @click="modify('pin', row)"><PhArrowLineUp aria-hidden="true" /></button>
                  <button class="remove" :disabled="busy" aria-label="删除" title="删除" @click="modify('delete', row)"><PhTrash aria-hidden="true" /></button>
                </div>
              </li>
            </ul>
          </div>
        </div>
      </section>
    </main>
    <template v-if="listVisible && isTauri()">
      <div v-for="edge in (['left', 'right', 'bottom'] as const)" :key="edge" :class="['resize-edge', `resize-${edge}`]"
        aria-hidden="true" @pointerdown.prevent="startEdgeDrag($event, edge)" @pointermove="moveEdgeDrag"
        @pointerup="finishEdgeDrag" @pointercancel="finishEdgeDrag" @lostpointercapture="finishEdgeDrag"></div>
    </template>
  </div>
</template>

<style>
:root {
  color-scheme: light;
  font: 13px/1.45 "IBM Plex Sans", "Noto Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif;
  color: var(--ink);
  --ink: #1a2330;
  --muted: #667284;
  --line: rgba(26, 35, 48, 0.09);
  --line-strong: rgba(26, 35, 48, 0.14);
  --surface: rgba(255, 255, 255, 0.78);
  --surface-solid: #ffffff;
  --accent: #1f5f8b;
  --accent-deep: #174a6d;
  --accent-soft: rgba(31, 95, 139, 0.1);
  --up: #d63b4a;
  --up-soft: rgba(214, 59, 74, 0.1);
  --down: #0d8a6a;
  --down-soft: rgba(13, 138, 106, 0.1);
  --shadow-sm: 0 1px 2px rgba(26, 35, 48, 0.04);
  --shadow-md: 0 8px 24px rgba(26, 35, 48, 0.06);
  --radius: 10px;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: transparent;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
button, input, select {
  font: inherit;
  color: inherit;
  background: var(--surface-solid);
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  padding: 6px 9px;
  transition: background .18s var(--ease), border-color .18s var(--ease), box-shadow .18s var(--ease), color .18s var(--ease), transform .18s var(--ease);
}
button { cursor: pointer; white-space: nowrap; -webkit-tap-highlight-color: transparent; }
button:enabled:hover { background: #f0f4f8; border-color: rgba(31, 95, 139, 0.28); }
button:enabled:active { transform: translateY(0.5px); }
button:disabled, select:disabled, input:disabled { cursor: default; opacity: .42; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
input { min-width: 0; }
input:focus, select:focus {
  border-color: rgba(31, 95, 139, 0.45);
  box-shadow: 0 0 0 3px var(--accent-soft);
  outline: none;
}
input::placeholder, .muted, small { color: var(--muted); }
input[type=checkbox], input[type=range] { accent-color: var(--accent); }
h1 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: -0.02em; line-height: 1.3; }
h2 { margin: 0; font-size: 13px; }
p { margin: 0; }
ul { margin: 0; padding: 0; list-style: none; }

@keyframes panel-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes glow-drift {
  0%, 100% { opacity: .9; transform: translate3d(0, 0, 0) scale(1); }
  50% { opacity: 1; transform: translate3d(2%, -1%, 0) scale(1.03); }
}

.shell {
  position: relative;
  isolation: isolate;
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background:
    linear-gradient(180deg, rgb(236, 242, 248), rgb(247, 249, 252));
}
.shell[data-market] {
  background: rgb(255 255 255 / var(--market-background-opacity));
  -webkit-text-fill-color: color-mix(in srgb, currentColor var(--market-text-opacity), transparent);
}
.shell-glow {
  pointer-events: none;
  position: absolute;
  inset: -20% -10% auto;
  height: 55%;
  background:
    radial-gradient(55% 70% at 12% 18%, rgba(31, 95, 139, 0.14), transparent 70%),
    radial-gradient(45% 55% at 88% 8%, rgba(13, 138, 106, 0.08), transparent 68%);
  animation: glow-drift 14s ease-in-out infinite;
  z-index: 0;
}
.toolbar, .content { position: relative; z-index: 1; }
.toolbar {
  z-index: 2;
  min-height: 44px;
  padding: 6px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid var(--line);
  background: rgba(255, 255, 255, .55);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
}
.brand-logo { display: block; width: 26px; height: 26px; flex: none; }
.mode {
  color: var(--accent-deep);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
  padding: 3px 7px;
  border-radius: 6px;
  background: var(--accent-soft);
}
.toolbar-actions { display: flex; align-items: center; gap: 4px; margin-left: auto; }
.icon-button {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  background: transparent;
  border-radius: 8px;
  color: var(--muted);
  font-size: 18px;
}
.icon-button:enabled:hover, .icon-button[aria-expanded=true] { color: var(--accent); background: var(--accent-soft); }
.content { display: flex; flex: 1; flex-direction: column; gap: 8px; min-width: 0; min-height: 0; overflow: auto; }
.content > .notice { margin: 8px 10px 0; }
.group-bar { display: flex; flex: none; align-items: center; border-bottom: 1px solid var(--accent-soft); }
.resize-edge { position: absolute; z-index: 2; touch-action: none; }
.resize-left, .resize-right { inset-block: 0 5px; width: 4px; cursor: ew-resize; }
.resize-left { left: 0; }
.resize-right { right: 0; }
.resize-bottom { inset: auto 0 0; height: 5px; cursor: ns-resize; }
.group-bar .manage-groups { flex: none; margin-inline: 2px; }
.compact .group-bar .manage-groups { height: 24px; color: var(--compact-text); }
.group-dialog {
  width: min(340px, calc(100% - 16px));
  max-height: calc(100% - 16px);
  padding: 12px;
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  background: var(--surface-solid);
  color: var(--ink);
  -webkit-text-fill-color: currentColor;
}
.group-dialog::backdrop { background: rgb(0 0 0 / 42%); }
.group-dialog[open] { display: flex; flex-direction: column; }
.group-dialog form, .group-dialog label, .managed-groups { display: grid; gap: 6px; }
.group-dialog form, .managed-groups { margin-top: 8px; }
.managed-groups { min-height: 0; overflow: auto; }
.managed-groups li { display: flex; align-items: center; gap: 4px; }
.managed-groups li > span { flex: 1; overflow-wrap: anywhere; }
.managed-groups button { padding: 4px 6px; font-size: 12px; }
.group-dialog-actions { display: flex; flex: none; justify-content: flex-end; gap: 6px; margin-top: 10px; }
.group-dialog .delete-group { color: #a62732; }
.watchlist { flex: 1; min-width: 0; min-height: 0; overflow: auto; }
.watchlist-body { display: flow-root; }
.layout-button {
  white-space: nowrap;
  font-size: 11px;
  font-weight: 600;
  padding: 4px 8px;
  border-radius: 8px;
  color: var(--accent-deep);
  background: rgba(255, 255, 255, 0.7);
}
.search {
  display: flex;
  gap: 7px;
  margin: 8px 10px;
}
.search-field {
  position: relative;
  flex: 1;
  min-width: 0;
}
.search-field > svg {
  position: absolute;
  top: 50%;
  left: 11px;
  color: var(--muted);
  transform: translateY(-50%);
  pointer-events: none;
}
.search input {
  width: 100%;
  height: 36px;
  padding: 0 34px;
  background: rgba(255, 255, 255, 0.92);
  box-shadow: var(--shadow-sm);
}
.search-field:focus-within > svg { color: var(--accent); }
.search-field kbd {
  position: absolute;
  top: 50%;
  right: 11px;
  color: var(--muted);
  display: grid;
  opacity: .6;
  transform: translateY(-50%);
  pointer-events: none;
}
.search-clear {
  display: grid;
  place-items: center;
  position: absolute;
  top: 5px;
  right: 5px;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
}
.search-clear:enabled:hover { background: var(--accent-soft); border-color: transparent; }
.search-submit {
  min-width: 62px;
  color: var(--accent);
  font-weight: 600;
  background: var(--accent-soft);
  border-color: transparent;
}
.search-submit:enabled:hover {
  background: rgba(31, 95, 139, 0.16);
  border-color: transparent;
}
.surface { background: var(--surface); }
.quote-table, .empty, .results, .login, .settings {
  margin: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: rgba(255, 255, 255, 0.72);
  box-shadow: var(--shadow-sm);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}
.notice {
  padding: 7px 10px;
  color: var(--accent-deep);
  background: linear-gradient(180deg, #eef5fb, #e8f0f8);
  border: 1px solid rgba(31, 95, 139, 0.12);
  border-radius: 8px;
  overflow-wrap: anywhere;
}
.watchlist-body > .notice { margin: 6px 10px; }
.empty {
  min-height: 218px;
  padding: 30px 20px;
  display: grid;
  place-items: center;
  align-content: center;
  gap: 8px;
  text-align: center;
  color: var(--muted);
}
.empty > svg { margin-bottom: 4px; color: var(--accent); }
.empty strong { color: var(--ink); font-size: 14px; font-weight: 650; }
.empty p { max-width: 240px; font-size: 12px; }
.empty-action { margin-top: 6px; padding-inline: 14px; color: var(--accent); font-weight: 600; background: var(--accent-soft); border-color: transparent; }
.empty-action:enabled:hover { background: rgba(31, 95, 139, 0.16); border-color: transparent; }
.quote-table {
  margin-top: 6px;
  margin-inline: 4px;
  overflow: hidden;
  border-color: rgba(26, 35, 48, 0.08);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.82);
  box-shadow: 0 5px 20px rgba(26, 35, 48, 0.045);
}
.quote-row {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px minmax(64px, auto) auto;
  align-items: center;
  gap: 9px;
  min-height: 62px;
  padding: 9px 4px;
  transition: background .18s var(--ease), box-shadow .18s var(--ease);
}
.quote-row + .quote-row { border-top: 1px solid var(--line); }
.quote-row:hover { background: rgba(31, 95, 139, 0.05); }
.quote-row:focus-within { background: rgba(31, 95, 139, 0.065); box-shadow: inset 2px 0 var(--accent); }
.stock {
  display: grid;
  justify-items: start;
  min-width: 0;
  padding: 2px;
  text-align: left;
  background: transparent;
  border: 0;
  border-radius: 6px;
}
.stock:enabled:hover { background: transparent; border-color: transparent; }
.stock-name {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.01em;
}
.stock small {
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
}
.quote-values { display: grid; justify-items: end; text-align: right; font-variant-numeric: tabular-nums; gap: 4px; }
.quote-price { color: var(--ink); font-size: 15px; font-weight: 700; line-height: 1; letter-spacing: -0.025em; }
.quote-change {
  min-width: 58px;
  padding: 2px 5px;
  border-radius: 5px;
  color: var(--muted);
  font-size: 11px;
  font-weight: 650;
  line-height: 1.15;
  text-align: center;
  letter-spacing: -0.02em;
  transition: color .2s var(--ease), background .2s var(--ease);
}
.quote-change.up {
  color: var(--up);
  background: var(--up-soft);
}
.quote-change.down {
  color: var(--down);
  background: var(--down-soft);
}
.quote-actions { display: flex; gap: 2px; color: var(--muted); }
.quote-actions button {
  display: grid;
  place-items: center;
  font-size: 16px;
  width: 26px;
  height: 26px;
  border: 0;
  background: transparent;
  padding: 0;
  border-radius: 7px;
}
.quote-actions button:enabled:hover { color: var(--accent); background: var(--accent-soft); }
.quote-actions .remove:enabled:hover { color: var(--up); background: var(--up-soft); }
.compact {
  --compact-text: #bdbdbd;
  padding: 0 4px 4px;
  color: var(--compact-text);
}
.shell.compact[data-market] {
  background: rgb(0 0 0 / var(--market-background-opacity));
}
.compact .toolbar {
  flex: 0 0 34px;
  min-height: 34px;
  padding: 0 2px;
  gap: 2px;
  border-color: rgb(255 255 255 / 10%);
  background: transparent;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.compact .toolbar > .icon-button, .compact .window-drag-handle { opacity: .24; transition: opacity .16s ease, background .16s ease; }
.compact .toolbar > .compact-close { opacity: .42; }
.compact .toolbar:hover > .icon-button, .compact .toolbar:hover .window-drag-handle,
.compact .toolbar:focus-within > .icon-button, .compact .toolbar:focus-within .window-drag-handle { opacity: 1; }
.compact .toolbar:hover { border-color: rgb(255 255 255 / 26%); }
.window-drag-handle {
  flex: 1 0 20px;
  height: 28px;
  display: grid;
  place-items: center;
  cursor: move;
}
.window-drag-handle > svg { pointer-events: none; }
.compact .icon-button {
  flex: 0 0 25px;
  width: 25px;
  height: 27px;
  border-radius: 5px;
  font-size: 17px;
  color: #f2f3f5;
}
.compact .icon-button:enabled:hover,
.compact .icon-button[aria-pressed=true],
.compact .icon-button[aria-expanded=true] { color: #fff; background: rgb(255 255 255 / 14%); }
.compact .compact-close:enabled:hover { background: rgb(204 87 87 / 32%); }
.toolbar-menu {
  position: absolute;
  top: 100%;
  left: 0;
  left: clamp(0px, var(--toolbar-menu-x), calc(100% - 124px));
  display: grid;
  width: 124px;
  padding: 4px;
  border: 1px solid rgb(255 255 255 / 16%);
  border-radius: 8px;
  background: #25282d;
  color: #f2f3f5;
  box-shadow: 0 6px 18px rgb(0 0 0 / 30%);
  line-height: 1.4;
}
.toolbar-menu button {
  padding: 5px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  text-align: left;
  font-size: 12px;
}
.toolbar-menu button:enabled:hover, .toolbar-menu button:focus-visible { background: rgb(255 255 255 / 12%); }
.compact-search {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px;
}
.compact-search input {
  flex: 1;
  width: 0;
  height: 26px;
  padding: 0 6px;
  border-color: rgb(255 255 255 / 32%);
  border-radius: 5px;
  background: rgb(20 22 25 / 50%);
  color: #f2f3f5;
  font-size: 11px;
}
.compact-search input::placeholder { color: #bdbdbd; }
.compact-search input:focus { border-color: rgb(255 255 255 / 64%); box-shadow: none; }
.cancel-compact-search {
  height: 27px;
  padding: 0 3px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  font-size: 11px;
}
.cancel-compact-search:enabled:hover { background: rgb(255 255 255 / 14%); }
.compact .watchlist { scrollbar-width: none; }
.compact .quote-table, .compact .empty, .compact .results, .compact .notice {
  margin-inline: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  backdrop-filter: none;
  color: inherit;
}
.compact .quote-table { margin-block: 0; }
.compact .quote-row {
  grid-template-columns: minmax(0, 1fr) auto;
  min-height: 23px;
  padding: 0;
  border: 0;
}
.compact .quote-row:hover { background: rgb(255 255 255 / 8%); }
.compact .quote-row:focus-within { background: rgb(255 255 255 / 10%); box-shadow: none; }
.compact .stock { padding: 0; color: var(--compact-text); }
.compact .stock-name { font-size: 14px; font-weight: 500; }
.compact .quote-values { grid-template-columns: 54px 45px; gap: 3px; }
.compact .quote-price, .compact .quote-change {
  min-width: 0;
  padding: 0;
  border-radius: 0;
  background: transparent;
  font-size: 12px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: inherit;
}
.compact .quote-price { grid-area: 1 / 1; }
.compact .empty { min-height: 150px; padding: 20px 8px; }
.compact .empty > svg, .compact .empty > p { display: none; }
.compact .empty strong { color: inherit; font-size: 12px; }
.compact .empty-action { color: inherit; background: rgb(255 255 255 / 10%); }
.compact .search-results { position: sticky; top: 0; z-index: 1; }
.compact .search-results .results {
  position: absolute;
  inset: 0 0 auto;
  max-height: 125px;
  margin: 3px 0 0;
  overflow: auto;
  border: 1px solid rgb(255 255 255 / 16%);
  border-radius: 8px;
  background: #25282d;
  color: #f2f3f5;
  box-shadow: 0 6px 18px rgb(0 0 0 / 30%);
}
.compact .result-name small, .compact .results button { color: inherit; }
.compact .results button {
  background: transparent;
}
.compact .results button:enabled:hover {
  background: rgb(255 255 255 / 15%);
}
.results { margin: 0 10px 6px; }
.results li {
  padding: 7px 10px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.results li + li { border-top: 1px solid var(--line); }
.result-name { min-width: 0; font-weight: 600; }
.results button {
  color: var(--accent);
  font-weight: 600;
  background: var(--accent-soft);
  border-color: transparent;
}
.results button:enabled:hover { background: rgba(31, 95, 139, 0.16); }

.login, .settings {
  display: grid;
  gap: 12px;
  margin: 10px;
  padding: 18px;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.82);
  box-shadow: 0 12px 32px rgba(26, 35, 48, 0.07);
}
.panel-heading { display: grid; gap: 5px; padding-bottom: 4px; }
.panel-heading .muted { font-size: 12px; }
.stealth-tip {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 8px;
  margin-top: 4px;
  padding: 9px 10px;
  border: 1px solid rgba(31, 95, 139, .09);
  border-radius: 9px;
  color: var(--muted);
  background: rgba(31, 95, 139, .055);
  font-size: 11px;
  line-height: 1.55;
}
.stealth-tip strong { color: var(--accent-deep); white-space: nowrap; }
.stealth-tip kbd { padding: 1px 4px; border: 1px solid var(--line-strong); border-radius: 4px; color: var(--ink); background: rgba(255, 255, 255, .65); font: 10px ui-monospace, SFMono-Regular, Menlo, monospace; white-space: nowrap; }
.panel-enter { animation: panel-in .28s var(--ease) both; }
.login label, .import-settings { display: grid; gap: 6px; font-weight: 500; }
.login label input { height: 36px; }
.login .primary { min-height: 36px; margin-top: 4px; }
.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 38px;
  padding: 5px 0;
  border-bottom: 1px solid var(--line);
  font-weight: 500;
}
.setting-row:last-of-type { border-bottom: 0; }
.setting-row input:not([type=checkbox]) { width: 48%; }
.setting-row input[type=checkbox] {
  appearance: none;
  position: relative;
  flex: none;
  width: 36px;
  height: 20px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: #cbd3dc;
  box-shadow: inset 0 1px 2px rgba(26, 35, 48, .12);
  cursor: pointer;
}
.setting-row input[type=checkbox]::after {
  content: "";
  position: absolute;
  top: 3px;
  left: 3px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px rgba(26, 35, 48, .22);
  transition: transform .2s var(--ease);
}
.setting-row input[type=checkbox]:checked { background: var(--accent); }
.setting-row input[type=checkbox]:checked::after { transform: translateX(16px); }
.opacity-setting { display: grid; grid-template-columns: minmax(0, 1fr) minmax(90px, 42%) 38px; }
.opacity-setting input { width: 100% !important; padding: 0; border: 0; background: transparent; box-shadow: none; }
.opacity-setting .opacity-value { color: var(--muted); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; }
.setting-row input[type=range] { height: 20px; cursor: pointer; }
.setting-row input[type=range]::-webkit-slider-runnable-track { height: 4px; border-radius: 999px; background: #d5dee7; }
.setting-row input[type=range]::-webkit-slider-thumb { width: 14px; height: 14px; margin-top: -5px; appearance: none; border: 3px solid #fff; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 1px rgba(31, 95, 139, .18), 0 2px 5px rgba(26, 35, 48, .18); }
.tray-icon-settings { display: grid; gap: 6px; }
.tray-icon-settings .setting-row img { margin-left: auto; object-fit: contain; }
.tray-icon-upload { display: grid; gap: 6px; font-weight: 500; }
.tray-icon-upload input, .import-settings input { width: 100%; padding: 5px; font-size: 11px; background: rgba(247, 249, 252, .8); }
.tray-icon-upload input::file-selector-button, .import-settings input::file-selector-button {
  margin-right: 8px;
  padding: 5px 9px;
  border: 0;
  border-radius: 6px;
  color: var(--accent-deep);
  background: var(--accent-soft);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.setting-row input[data-shortcut-field] { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; text-align: right; background: rgba(247, 249, 252, .85); }
.settings-actions {
  position: sticky;
  z-index: 2;
  bottom: -18px;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin: 2px -18px -18px;
  padding: 12px 18px 18px;
  border-top: 1px solid var(--line);
  background: linear-gradient(180deg, rgba(255, 255, 255, .82), rgba(255, 255, 255, .97) 35%);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}
.settings-actions button { min-width: 82px; min-height: 34px; }
.shell[data-market] :is(.toolbar, .quote-table, .empty, .results, .layout-button, .search input) {
  background: transparent;
  box-shadow: none;
  backdrop-filter: none;
}
.shell[data-market] :is(.notice, .mode, .update-notice, .empty-action, .results button, .search-submit) {
  background: color-mix(in srgb, var(--accent-soft) var(--market-background-opacity), transparent);
}
.shell[data-market] .quote-change.up {
  background: color-mix(in srgb, var(--up-soft) var(--market-background-opacity), transparent);
}
.shell[data-market] .quote-change.down {
  background: color-mix(in srgb, var(--down-soft) var(--market-background-opacity), transparent);
}
.shell[data-market] .toolbar-menu,
.shell.compact[data-market] .search-results .results {
  background: rgb(37 40 45 / var(--market-background-opacity));
}
.shell.compact[data-market] .compact-search input {
  background: color-mix(in srgb, rgb(20 22 25 / 50%) var(--market-background-opacity), transparent);
}
.shell.compact[data-market] .quote-change { background: transparent; }
.primary {
  background: linear-gradient(180deg, #256891, var(--accent));
  border-color: transparent;
  color: #fff;
  font-weight: 650;
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.18) inset, 0 6px 14px rgba(31, 95, 139, 0.22);
}
.primary:enabled:hover {
  background: linear-gradient(180deg, #2a729d, var(--accent-deep));
  border-color: transparent;
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    scroll-behavior: auto !important;
    animation-duration: .01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: .01ms !important;
  }
}

@media (max-width: 320px) {
  .quote-row { grid-template-columns: minmax(0, 1fr) 44px minmax(60px, auto) auto; gap: 6px; padding-inline: 9px 7px; }
  .quote-actions { gap: 0; }
  .quote-actions button { width: 23px; }
  .settings { padding-inline: 14px; }
  .settings-actions { margin-inline: -14px; padding-inline: 14px; }
}
</style>
