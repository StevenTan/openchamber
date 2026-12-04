import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ClientSideConnection, SessionNotification } from '@agentclientprotocol/sdk';
import { TITLE_SYSTEM_PROMPT } from '../opencode/session-title-plugin.js';

const run = promisify(execFile);

export function createAntigravityTitles() {
  const replies = new Map<string, string[]>();
  return {
    update({ sessionId, update }: SessionNotification) {
      const chunks = replies.get(sessionId);
      if (!chunks) return false;
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') chunks.push(update.content.text);
      return true;
    },
    async generate(acp: ClientSideConnection, text: string, data: string, command: { binary: string; env: NodeJS.ProcessEnv }, signal: AbortSignal) {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-title-'));
      try {
        const { sessionId } = await acp.newSession({ cwd: home, mcpServers: [] });
        const chunks: string[] = [];
        replies.set(sessionId, chunks);
        try {
          await acp.setSessionConfigOption({ sessionId, configId: 'model', value: 'gemini-4-hydrogen' });
          await acp.setSessionConfigOption({ sessionId, configId: 'thought_level', value: 'low' });
          signal.throwIfAborted();
          const cancel = () => { void acp.cancel({ sessionId }).catch(() => {}); };
          signal.addEventListener('abort', cancel, { once: true });
          try {
            const result = await acp.prompt({ sessionId, prompt: [{ type: 'text', text: TITLE_SYSTEM_PROMPT }, { type: 'text', text: JSON.stringify({ message: text }) }] });
            return result.stopReason === 'end_turn' ? chunks.join('').trim() : '';
          } finally {
            signal.removeEventListener('abort', cancel);
          }
        } finally {
          replies.delete(sessionId);
          try {
            await acp.closeSession({ sessionId });
          } finally {
            const gemini = path.join(home, '.gemini');
            await fs.mkdir(gemini, { recursive: true });
            await fs.symlink(data, path.join(gemini, 'antigravity-cli'), 'junction');
            await run(command.binary, ['conversations', 'clean', '--yes', sessionId], {
              env: { ...command.env, HOME: home, USERPROFILE: home, GEMINI_HOME: gemini },
            });
            await fs.rm(path.join(data, 'brain', sessionId), { recursive: true, force: true });
          }
        }
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    },
  };
}
