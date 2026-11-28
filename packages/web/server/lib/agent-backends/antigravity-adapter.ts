import type { BackendRuntime } from './contracts.js';
import type { createAntigravityBackend } from './antigravity.js';
import { createAntigravityConversations } from './antigravity-conversations.js';

export function createAntigravityAdapter(backend: ReturnType<typeof createAntigravityBackend>): BackendRuntime {
  return {
    id: 'antigravity', providers: ['antigravity'],
    conversations: ({ directory }) => createAntigravityConversations(backend, directory),
  };
}
