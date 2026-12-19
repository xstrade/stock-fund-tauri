<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { listen } from '@tauri-apps/api/event'
import { desktopCommand, isTauri } from './desktop'

const props = defineProps({ visible: Boolean, showNotice: Boolean })
const emit = defineEmits<{ openSettings: [] }>()

const desktop = isTauri()
type InstallableUpdate = { version: string; notes: string | null }
type UpdateFailure = 'check' | 'download' | 'verify' | 'install'
type UpdateStatus =
  | { status: 'disabled' | 'current' }
  | { status: 'checking'; cached: InstallableUpdate | null }
  | { status: 'downloading'; version: string; downloaded_bytes: number; total_bytes: number | null; cached: InstallableUpdate | null }
  | { status: 'verifying'; version: string; cached: InstallableUpdate | null }
  | ({ status: 'ready'; error: UpdateFailure | null } & InstallableUpdate)
  | { status: 'installing' | 'installed'; version: string }
  | { status: 'error'; error: UpdateFailure }
type Snapshot = UpdateStatus & { revision: number; current_version: string }

const update = ref<Snapshot | null>(null)
const installable = computed(() => {
  const snapshot = update.value
  if (snapshot?.status === 'ready') return snapshot
  if (snapshot?.status === 'checking' || snapshot?.status === 'downloading' || snapshot?.status === 'verifying') {
    return snapshot.cached
  }
  return null
})
const dismissedNotices = ref(new Set<string>())
const notice = computed(() => {
  const snapshot = update.value
  if (snapshot?.status === 'installed') {
    return { key: `installed:${snapshot.version}`, text: '更新已安装，待重启' }
  }
  if (installable.value) {
    return { key: `ready:${installable.value.version}`, text: `版本 ${installable.value.version} 可安装` }
  }
  if (snapshot?.status === 'downloading' || snapshot?.status === 'verifying') {
    const text = snapshot.status === 'downloading' ? '更新下载中' : '更新验签中'
    return { key: `download:${snapshot.version}`, text }
  }
  return null
})
const progress = computed(() => {
  const snapshot = update.value
  if (snapshot?.status !== 'downloading') return null
  const { downloaded_bytes: downloaded, total_bytes: total } = snapshot
  const transferred = formatBytes(downloaded)
  if (total === null) return { text: `已下载 ${transferred}` }
  const percent = Math.floor(downloaded / total * 100)
  return { text: `${percent}% · ${transferred} / ${formatBytes(total)}`, downloaded, total }
})
const failure = ref('')
const checking = ref(false)
const restarting = ref(false)
const installing = ref(false)
const preparing = computed(() => update.value?.status === 'downloading' || update.value?.status === 'verifying')
const checkInProgress = computed(() => checking.value || update.value?.status === 'checking' || preparing.value)
const showCheck = computed(() => {
  const status = update.value?.status
  if (status === 'installing' || status === 'installed' || status === 'disabled') return false
  return checkInProgress.value || (!update.value && Boolean(failure.value)) ||
    status === 'current' || status === 'ready' || status === 'error'
})
const showChecking = computed(() => update.value?.status === 'checking' ||
  (checking.value && showCheck.value && !preparing.value && !installing.value),
)
const updateError = computed(() => {
  const snapshot = update.value
  return snapshot?.status === 'ready' || snapshot?.status === 'error' ? snapshot.error : null
})
const failureMessages: Record<UpdateFailure, string> = {
  check: '检查更新失败，请重试。',
  download: '下载更新失败，请重试。',
  verify: '更新包验签失败，请重新检查更新。',
  install: '安装更新失败，请重试安装。',
}
const failureText = computed(() => {
  const error = updateError.value
  if (error === 'download' && installable.value) return '新版下载失败，仍可安装已下载的版本。'
  if (error === 'install' && !installable.value) return '安装更新失败，请重新检查更新。'
  return error ? failureMessages[error] : ''
})
const canRetryCheck = computed(() => !checkInProgress.value && updateError.value &&
  (updateError.value !== 'install' || !installable.value),
)
let unlisten: (() => void) | undefined
let disposed = false

function formatBytes(bytes: number) {
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function apply(snapshot: Snapshot) {
  if (update.value && snapshot.revision <= update.value.revision) return
  failure.value = ''
  update.value = snapshot
}

async function refresh() {
  const snapshot = await desktopCommand<Snapshot>('app_update_status')
  if (snapshot) apply(snapshot)
}

async function check() {
  if (checkInProgress.value || installing.value) return
  checking.value = true
  failure.value = ''
  try {
    await desktopCommand('check_app_update')
    await refresh()
  } catch {
    failure.value = '检查更新失败，请重试。'
  } finally {
    checking.value = false
  }
}

async function install() {
  const candidate = installable.value
  if (!candidate || installing.value) return
  installing.value = true
  failure.value = ''
  try {
    await desktopCommand('install_app_update', { version: candidate.version })
    await refresh()
  } catch {
    await refresh().catch(() => {})
    if (updateError.value !== 'install') failure.value = '安装未完成，请确认可安装的版本后重试。'
  } finally {
    installing.value = false
  }
}

async function restart() {
  if (update.value?.status !== 'installed' || restarting.value) return
  restarting.value = true
  failure.value = ''
  try {
    await desktopCommand('restart_after_update')
  } catch {
    failure.value = '重新启动失败，请重试。'
    restarting.value = false
  }
}

function refreshOnFocus() {
  if (desktop) void refresh().catch(() => { failure.value = '无法读取更新状态，请重试。' })
}

watch(() => props.visible, visible => {
  if (visible) refreshOnFocus()
})

onMounted(async () => {
  if (!desktop) return
  window.addEventListener('focus', refreshOnFocus)
  try {
    const cleanup = await listen<Snapshot>('app-update-status', ({ payload }) => apply(payload))
    if (disposed) {
      cleanup()
      return
    }
    unlisten = cleanup
    await refresh()
  } catch {
    failure.value = '无法读取更新状态，请重试。'
  }
})

onUnmounted(() => {
  window.removeEventListener('focus', refreshOnFocus)
  disposed = true
  unlisten?.()
})
</script>

<template>
  <section v-if="desktop && visible" class="update-panel" aria-label="应用更新">
    <h2>应用更新</h2>
    <p v-if="update">当前运行版本 {{ update.current_version }}</p>
    <p v-if="update?.status === 'disabled'">当前安装包未配置更新源。</p>
    <p v-else-if="showChecking" role="status">正在检查更新…</p>
    <p v-else-if="update?.status === 'current' && !failure" role="status">当前已是最新版本。</p>
    <template v-else-if="update?.status === 'downloading' && progress">
      <p role="status">正在下载版本 {{ update.version }}…</p>
      <progress aria-label="更新下载进度" :value="progress.downloaded" :max="progress.total"></progress>
      <p>{{ progress.text }}</p>
    </template>
    <p v-else-if="update?.status === 'verifying'" role="status">正在验证版本 {{ update.version }} 的签名…</p>
    <p v-else-if="update?.status === 'installing'" role="status">正在安装 {{ update.version }}…</p>
    <template v-else-if="update?.status === 'installed'">
      <p role="status">已安装 {{ update.version }}，重启后生效。</p>
      <button type="button" class="update-action" :disabled="restarting" @click="restart">重新启动</button>
    </template>
    <template v-if="installable">
      <p class="update-title" role="status">版本 {{ installable.version }} 已下载，可安装</p>
      <p v-if="installable.notes" class="update-notes">{{ installable.notes }}</p>
      <button type="button" class="update-action" :disabled="installing" @click="install">安装 {{ installable.version }}</button>
    </template>
    <p v-if="failure" class="update-failure" role="alert">{{ failure }}</p>
    <p v-else-if="failureText" class="update-failure" role="status">{{ failureText }}</p>
    <button
      v-if="showCheck"
      type="button"
      class="update-check"
      :disabled="checkInProgress || installing"
      @click="check"
    >{{ canRetryCheck ? '重试检查更新' : '检查更新' }}</button>
  </section>
  <div
    v-else-if="desktop && showNotice && notice && !dismissedNotices.has(notice.key)"
    class="update-notice"
    role="group"
    aria-label="应用更新提醒"
  >
    <button type="button" class="update-notice-link" @click="emit('openSettings')">
      <span class="update-notice-text">{{ notice.text }}</span><span aria-hidden="true">查看</span>
    </button>
    <button
      type="button"
      class="update-notice-close"
      aria-label="收起更新提醒"
      @click="dismissedNotices.add(notice.key)"
    >×</button>
  </div>
</template>

<style scoped>
.update-panel {
  margin: 8px 10px 0;
  padding: 10px 12px;
  display: grid;
  gap: 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: rgba(255, 255, 255, 0.72);
  box-shadow: var(--shadow-sm);
  color: var(--accent-deep);
}
.update-panel h2 {
  margin: 0;
  font-size: 14px;
  color: var(--ink);
}
.update-notice {
  margin: 0 10px;
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: 6px;
  background: var(--accent-soft);
  color: var(--accent-deep);
}
.update-notice button {
  min-height: 24px;
  padding: 2px 7px;
  border: 0;
  background: transparent;
  color: inherit;
}
.update-notice-link {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-width: 0;
  font-size: 12px;
}
.update-notice-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.update-notice-close { min-width: 25px; font-size: 15px; }
.update-notice button:hover { background: rgba(31, 95, 139, 0.1); }
.update-panel progress { width: 100%; accent-color: var(--accent); }
.update-title { font-weight: 650; color: var(--ink); }
.update-action {
  justify-self: start;
  color: #fff;
  font-weight: 650;
  background: linear-gradient(180deg, #256891, var(--accent));
  border-color: transparent;
  box-shadow: 0 6px 14px rgba(31, 95, 139, 0.18);
}
.update-action:enabled:hover {
  background: linear-gradient(180deg, #2a729d, var(--accent-deep));
  border-color: transparent;
}
.update-check {
  justify-self: start;
  color: var(--accent);
  font-weight: 600;
  background: var(--accent-soft);
  border-color: transparent;
}
.update-check:enabled:hover {
  background: rgba(31, 95, 139, 0.16);
  border-color: transparent;
}
.update-notes {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 7rem;
  overflow: auto;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(31, 95, 139, 0.05);
  color: var(--muted);
}
.update-failure { color: var(--up); }
</style>
