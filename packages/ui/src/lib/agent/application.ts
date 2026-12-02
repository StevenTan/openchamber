import type { AgentBackend } from './backend'
import type { RuntimeSnapshot } from './runtime'
import { runtimeFetch } from '../runtime-fetch'

async function readBackends<T>(backends: AgentBackend[], read: (backend: AgentBackend) => Promise<RuntimeSnapshot<T> | null>) {
  const results = await Promise.allSettled(backends.map(async backend => {
    if (backend.id === 'opencode' && !await backend.runtime.checkHealth()) return null
    return read(backend)
  }))
  const data: T[] = []
  const unavailableBackends: string[] = []
  results.forEach((result, index) => {
    if (result.status === 'rejected' || result.value === null) unavailableBackends.push(backends[index].id)
    else { data.push(result.value.data); unavailableBackends.push(...result.value.unavailableBackends) }
  })
  return { data, unavailableBackends }
}

export function createApplicationBackend(opencode: AgentBackend, antigravity: AgentBackend): AgentBackend {
  return {
    id: 'application',
    client: opencode.client,
    runtime: {
      ...opencode.runtime,
      checkHealth: async () => (await runtimeFetch('/health')).ok,
      probeHealth: async () => { try { return (await runtimeFetch('/health')).ok ? 'healthy' : 'unhealthy' } catch { return 'unreachable' } },
      prepare() {},
      getInitializationError: async message => message,
      async getActiveSessionStatuses(directory) {
        const snapshot = await readBackends([opencode, antigravity], backend => backend.runtime.getActiveSessionStatuses(directory))
        return { ...snapshot, data: Object.fromEntries(snapshot.data.flatMap(data => Object.entries(data))) }
      },
      async listPendingForms(options) {
        const snapshot = await readBackends([opencode, antigravity], backend => backend.runtime.listPendingForms(options))
        return { ...snapshot, data: snapshot.data.flat() }
      },
      async listPendingPermissions(options) {
        const snapshot = await readBackends([opencode, antigravity], backend => backend.runtime.listPendingPermissions(options))
        return { ...snapshot, data: snapshot.data.flat() }
      },
      setDirectory(directory) { opencode.runtime.setDirectory(directory); antigravity.runtime.setDirectory(directory) },
      reconnectToRuntimeBaseUrl() { opencode.runtime.reconnectToRuntimeBaseUrl(); antigravity.runtime.reconnectToRuntimeBaseUrl() },
    },
    events: opencode.events,
  }
}
