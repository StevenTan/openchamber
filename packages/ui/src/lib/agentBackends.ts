import { createOpenCodeBackend } from './opencode/backend'
import { registerAgentBackend } from './agent/registry'
import { createAntigravityAdapter } from './agent/antigravity'
import { createApplicationBackend } from './agent/application'
import { isVSCodeRuntime } from './desktop'
import { createConversationHttpClient } from './agent/http-client'
import { createConversationEventSource } from './agent/http-events'

const standard = createOpenCodeBackend()
const events = createConversationEventSource()
const antigravity = createAntigravityAdapter(events)
const client = createConversationHttpClient('opencode', standard.runtime)
const opencode = { ...standard, events, client, runtime: {
  ...standard.runtime,
  listPendingForms: client.listPendingForms,
  listPendingPermissions: client.listPendingPermissions,
  getLocation: client.getLocation,
  getFilesystemHome: client.getFilesystemHome,
  getConfiguration: client.getConfiguration,
  listProjects: client.listProjects,
  getVcs: client.getVcs,
  getActiveSessionStatuses: client.getActiveSessionStatuses,
} }
registerAgentBackend('opencode', () => isVSCodeRuntime() ? standard : opencode)
registerAgentBackend('antigravity', () => antigravity)
registerAgentBackend('application', () => isVSCodeRuntime() ? standard : { ...createApplicationBackend(opencode, antigravity), client: opencode.client })
