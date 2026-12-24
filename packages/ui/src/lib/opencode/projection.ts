import type { SessionInboxInfo } from '@opencode/client'
import { projectInboxMessage } from '@openchamber/sdk/conversations/opencode'
import type { PendingInboxMessage } from '../agent/client'

export * from '@openchamber/sdk/conversations/opencode'

export function projectSessionInbox(sessionID: string, items: readonly SessionInboxInfo[]): PendingInboxMessage[] {
  return items.flatMap(item => {
    const projected = projectInboxMessage(item, { sessionID, messageID: item.id, created: item.time.created })
    return projected ? [{ ...projected, delivery: item.delivery }] : []
  })
}
