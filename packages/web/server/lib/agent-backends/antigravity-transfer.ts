import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type { AcpConversation } from '@openchamber/sdk/agent-backends';
import { copyAntigravityDatabase } from './antigravity-fork.js';

export async function configureSelection(session: AcpConversation, nativeID: string, acp: ClientSideConnection, config: AcpConversation['config'] = []) {
  const selected = session.config;
  for (const category of ['model', 'thought_level']) {
    const option = selected.find(item => item.category === category);
    if (option?.type === 'select') config = (await acp.setSessionConfigOption({ sessionId: nativeID, configId: option.id, value: option.currentValue })).configOptions;
  }
  return config;
}

export async function summarizeTransfer(source: AcpConversation, sourceFile: string, acp: ClientSideConnection, summaries: Map<string, string[]>, request: string) {
  const empty = !source.turns.length;
  const nativeID = empty ? (await acp.newSession({ cwd: source.directory, mcpServers: [] })).sessionId : randomUUID();
  const file = path.join(path.dirname(sourceFile), `${nativeID}.db`);
  let opened = empty;
  try {
    if (!empty) {
      copyAntigravityDatabase(sourceFile, file, nativeID);
      await acp.loadSession({ sessionId: nativeID, cwd: source.directory, mcpServers: [] });
      opened = true;
    }
    await configureSelection(source, nativeID, acp);
    const chunks: string[] = [];
    summaries.set(nativeID, chunks);
    const result = await acp.prompt({ sessionId: nativeID, prompt: [{ type: 'text', text: request }] });
    if (result.stopReason !== 'end_turn') throw new Error('Antigravity summary stopped: ' + result.stopReason);
    return chunks.join('');
  } finally {
    summaries.delete(nativeID);
    try {
      if (opened) await acp.closeSession({ sessionId: nativeID });
    } finally {
      for (const suffix of ['', '-wal', '-shm', '.compact']) await fs.rm(file + suffix, { force: true });
      await fs.rm(path.join(path.dirname(sourceFile), '..', 'brain', nativeID), { recursive: true, force: true });
    }
  }
}
