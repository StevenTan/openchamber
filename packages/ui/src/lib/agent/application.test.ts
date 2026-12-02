import { expect, test } from 'bun:test'
import { createApplicationBackend } from './application'
import { createOpenCodeBackend } from '../opencode/backend'
import { createAntigravityAdapter } from './antigravity'
import { registerAgentBackend } from './registry'
import { mergeRequestSnapshot, mergeStatusSnapshot, snapshotCoversSession } from './snapshots'
import type { SessionStatus } from './model'
import type { FormRequest, PermissionRequest } from './requests'
import { createConversationHttpClient } from './http-client'

test('host health and readable backend activity remain available independently', async () => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ status: 'ok' })
  let openCodeReady = false
  let nativeFailed = false
  let openCodeReads = 0
  const form: FormRequest = { id: 'frm_native', sessionID: 'ses_ag_native', title: 'Question', fields: [{ key: 'answer', type: 'string' }] }
  const permission: PermissionRequest = { id: 'per_oc_native', sessionID: 'ses_ag_native', action: 'edit', resources: ['file'] }
  const opencode = createOpenCodeBackend()
  const antigravity = createAntigravityAdapter()
  opencode.runtime = { ...opencode.runtime,
    checkHealth: async () => openCodeReady,
    getActiveSessionStatuses: async () => { openCodeReads++; return { data: {}, unavailableBackends: [] } },
    listPendingForms: async () => ({ data: [], unavailableBackends: [] }),
    listPendingPermissions: async () => ({ data: [], unavailableBackends: [] }),
  }
  antigravity.runtime = { ...antigravity.runtime,
    getActiveSessionStatuses: async () => { if (nativeFailed) throw new Error('Native unavailable'); return { data: { ses_ag_native: { type: 'busy' } }, unavailableBackends: [] } },
    listPendingForms: async () => ({ data: [form], unavailableBackends: [] }),
    listPendingPermissions: async () => ({ data: [permission], unavailableBackends: [] }),
  }
  registerAgentBackend('opencode', () => opencode)
  registerAgentBackend('antigravity', () => antigravity)
  const app = createApplicationBackend(opencode, antigravity, { client: createConversationHttpClient('opencode', opencode.runtime), events: opencode.events })
  try {
    expect(await app.runtime.checkHealth()).toBe(true)
    const snapshot = (await app.runtime.getActiveSessionStatuses('/repo'))!
    expect(snapshot).toEqual({ data: { ses_ag_native: { type: 'busy' } }, unavailableBackends: ['opencode'] })
    expect(openCodeReads).toBe(0)
    expect(mergeStatusSnapshot<SessionStatus>(snapshot, { ses_standard: { type: 'busy' }, ses_ag_finished: { type: 'busy' } })).toEqual({ ses_standard: { type: 'busy' }, ses_ag_native: { type: 'busy' } })
    const oldForm = { ...form, id: 'frm_standard', sessionID: 'ses_standard' }
    expect(mergeRequestSnapshot(await app.runtime.listPendingForms({ directories: ['/repo'] }), { ses_standard: [oldForm], ses_ag_finished: [{ ...form, sessionID: 'ses_ag_finished' }] })).toEqual([oldForm, form])
    expect((await app.runtime.listPendingPermissions({ directories: ['/repo'] })).data).toEqual([permission])
    openCodeReady = true
    nativeFailed = true
    const recovered = (await app.runtime.getActiveSessionStatuses('/repo'))!
    expect(recovered).toEqual({ data: {}, unavailableBackends: ['antigravity'] })
    expect(mergeStatusSnapshot<SessionStatus>(recovered, { ses_standard: { type: 'busy' }, ses_ag_native: { type: 'busy' } })).toEqual({ ses_ag_native: { type: 'busy' } })
    expect(snapshotCoversSession(recovered, 'ses_standard')).toBe(true)
    expect(snapshotCoversSession(recovered, 'ses_ag_native')).toBe(false)
    expect(await app.runtime.probeHealth()).toBe('healthy')
  } finally { globalThis.fetch = previousFetch }
})
