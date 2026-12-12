<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { listen } from '@tauri-apps/api/event'
import { desktopCommand, isTauri } from './desktop'

defineProps({ visible: Boolean })

const desktop = isTauri()
type UpdateStatus =
  | { status: 'disabled' | 'checking' | 'current' | 'installing' | 'installed' }
  | { status: 'downloading'; version: string }
  | { status: 'ready'; version: string; notes: string | null; error: string | null }
  | { status: 'error'; message: string }
type Snapshot = UpdateStatus & { revision: number }

const update = ref<Snapshot | null>(null)
const failure = ref('')
const restarting = ref(false)
const installing = ref(false)
let unlisten: (() => void) | undefined
let disposed = false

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
  if (update.value?.status !== 'ready' || installing.value) return
  installing.value = true
  failure.value = ''
  try {
    await desktopCommand('install_app_update', { version: update.value.version })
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

onMounted(async () => {
  if (!desktop) return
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
  disposed = true
  unlisten?.()
})
</script>

<template>
  <section
    v-if="desktop && (visible || ['downloading', 'ready', 'installing', 'installed'].includes(update?.status ?? ''))"
    class="update-panel"
    aria-label="应用更新"
  >
    <p v-if="update?.status === 'disabled'">当前安装包未配置更新源。</p>
    <p v-else-if="update?.status === 'checking'" role="status">正在检查更新…</p>
    <p v-else-if="update?.status === 'current'" role="status">当前已是最新版本。</p>
    <p v-else-if="update?.status === 'downloading'" role="status">正在下载并验证版本 {{ update.version }}…</p>
    <p v-else-if="update?.status === 'installing'" role="status">正在安装更新…</p>
    <template v-else-if="update?.status === 'ready'">
      <p class="update-title" role="status">版本 {{ update.version }} 已下载</p>
      <p v-if="visible && update.notes" class="update-notes">{{ update.notes }}</p>
      <button type="button" class="update-action" :disabled="installing" @click="install">安装更新</button>
      <p v-if="visible && update.error && !failure" class="update-failure" role="status">{{ update.error }}</p>
    </template>
    <template v-else-if="update?.status === 'installed'">
      <p role="status">更新安装完成。</p>
      <button type="button" class="update-action" :disabled="restarting" @click="restart">重新启动</button>
    </template>
    <p v-else-if="update?.status === 'error' && !failure" class="update-failure" role="status">{{ update.message }}</p>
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
