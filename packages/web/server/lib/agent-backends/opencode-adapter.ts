import type { OpenCodeClient } from '@opencode/client';
import type { BackendRuntime } from './contracts.js';
import { createOpenCodeConversations } from './opencode-conversations.js';
import type { ConversationRuntime } from './conversation-runtime.js';

export function createOpenCodeAdapter(history: ConversationRuntime, client: (directory?: string, requestFetch?: typeof fetch) => OpenCodeClient): BackendRuntime {
  return {
    id: 'opencode', providers: [],
    conversations: ({ directory, fetch }) => createOpenCodeConversations({ client: client(directory, fetch), directory }, history),
  };
}
