import { normalizePath } from '../pathNormalization'
import { forgetOpenCodeTrustDeclines } from '../opencodeTrust'
import { markStartupTrace } from '../startupTrace'

type ConversationDirectory = { current: string | undefined }
export const conversationDirectory: ConversationDirectory = { current: undefined }

export function setConversationDirectory(value: string | undefined): void {
  const normalized = normalizePath(value) ?? value
  if (conversationDirectory.current !== normalized) {
    markStartupTrace('opencodeClient:setDirectory', { previous: conversationDirectory.current ?? null, next: normalized ?? null })
    forgetOpenCodeTrustDeclines()
  }
  conversationDirectory.current = normalized
}
