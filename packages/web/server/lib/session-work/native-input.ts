import type { BackendRegistry } from '../agent-backends/registry.js';
import { sessionInfo } from '../agent-backends/sessions.js';
import type { createSessionWorkRuntime } from './runtime.js';

export async function readNativeWorkSession(registry: BackendRegistry, sessionID: string) {
  const adapter = registry.forSession(sessionID);
  return adapter.id === 'opencode' ? undefined : sessionInfo(await adapter.conversations({}).get(sessionID));
}

export function createNativeWorkInput(
  userInput: (sessionID: string) => void,
  observeCommandEvent: (event: { type: string; properties: { sessionID: string } }) => void,
  onUserMessage: ReturnType<typeof createSessionWorkRuntime>['onUserMessage'],
) {
  return (sessionID: string, directory: string) => {
    userInput(sessionID);
    observeCommandEvent({ type: 'openchamber.session.input', properties: { sessionID } });
    onUserMessage({ sessionId: sessionID, directory, createdAt: Date.now() });
  };
}
