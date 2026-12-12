<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { listen } from '@tauri-apps/api/event'
import { desktopCommand, isTauri } from './desktop'

const props = defineProps({ visible: Boolean })

const desktop = isTauri()
type InstallableUpdate = { version: string; notes: string | null }
type UpdateStatus =
  | { status: 'disabled' | 'checking' | 'current' | 'installing' | 'installed' }
  | { status: 'downloading'; version: string; downloaded_bytes: number; total_bytes: number | null; cached: InstallableUpdate | null }
  | { status: 'verifying'; version: string; cached: InstallableUpdate | null }
  | ({ status: 'ready'; error: string | null } & InstallableUpdate)
  | { status: 'error'; message: string }
type Snapshot = UpdateStatus & { revision: number; current_version: string }

const update = ref<Snapshot | null>(null)
const installable = computed(() => {
  const snapshot = update.value
  if (snapshot?.status === 'ready') return snapshot
  if (snapshot?.status === 'downloading' || snapshot?.status === 'verifying') return snapshot.cached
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
const restarting = ref(false)
const installing = ref(false)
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
  failure.value = ''
  try {
    await desktopCommand('check_app_update')
    await refresh()
  } catch (error) {
    failure.value = String(error)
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
  } catch (error) {
    failure.value = String(error)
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
  } catch (error) {
    failure.value = String(error)
    restarting.value = false
  }
}

function refreshOnFocus() {
  if (desktop) void refresh().catch(error => { failure.value = String(error) })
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
  } catch (error) {
    failure.value = String(error)
  }
})

onUnmounted(() => {
  window.removeEventListener('focus', refreshOnFocus)
  disposed = true
  unlisten?.()
})
</script>

<template>
  <section
    v-if="desktop && (visible || ['downloading', 'verifying', 'ready', 'installing', 'installed'].includes(update?.status ?? ''))"
    class="update-panel"
    aria-label="应用更新"
  >
    <p v-if="visible && update">当前版本 {{ update.current_version }}</p>
    <p v-if="update?.status === 'disabled'">当前安装包未配置更新源。</p>
    <p v-else-if="update?.status === 'checking'" role="status">正在检查更新…</p>
    <p v-else-if="update?.status === 'current'" role="status">当前已是最新版本。</p>
    <template v-else-if="update?.status === 'downloading' && progress">
      <p role="status">正在下载版本 {{ update.version }}…</p>
      <progress aria-label="更新下载进度" :value="progress.downloaded" :max="progress.total"></progress>
      <p>{{ progress.text }}</p>
    </template>
    <p v-else-if="update?.status === 'verifying'" role="status">正在验证版本 {{ update.version }} 的签名…</p>
    <p v-else-if="update?.status === 'installing'" role="status">正在安装更新…</p>
    <template v-else-if="update?.status === 'installed'">
      <p role="status">更新安装完成。</p>
      <button type="button" class="update-action" :disabled="restarting" @click="restart">重新启动</button>
    </template>
    <p v-else-if="update?.status === 'error' && !failure" class="update-failure" role="status">{{ update.message }}</p>
    <template v-if="installable">
      <p class="update-title" role="status">版本 {{ installable.version }} 已通过验签，可安装</p>
      <p v-if="visible && installable.notes" class="update-notes">{{ installable.notes }}</p>
      <button type="button" class="update-action" :disabled="installing" @click="install">安装更新</button>
      <p v-if="visible && update?.status === 'ready' && update.error && !failure" class="update-failure" role="status">{{ update.error }}</p>
    </template>
    <p v-if="failure" class="update-failure" role="alert">{{ failure }}</p>
    <button
      v-if="visible && ['current', 'ready', 'error'].includes(update?.status ?? '')"
      type="button"
      class="update-check"
      :disabled="installing"
      @click="check"
    >检查更新</button>
  </section>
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
