import { randomUUID } from 'node:crypto';
import { SessionID } from '@opencode/schema/session-id';
import fs from 'node:fs/promises';
import { z } from 'zod';
import type { CheckpointSpan, MessageRecord } from '@openchamber/sdk/conversations/http';
import { checkpointUsage } from './recent-context.js';
import type { CompactionMessage, Session } from '@openchamber/sdk/conversations/model';
import { isRecord, isString } from '../shared/object-guards.js';
import { createMessageId } from '../dispatch-results/runtime.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import type { ConversationApi } from './conversation-contract.js';
import type { BackendRegistry } from './registry.js';
import type { ConversationRuntime } from './conversation-runtime.js';
import type { ConversationStorage } from './conversation-storage.js';
import { checkpointText, recentAntigravityContext } from './antigravity-checkpoint.js';
import { nextForkTitle } from './fork-title.js';

interface Options {
  registry: BackendRegistry;
  storage: ConversationStorage;
  history: ConversationRuntime;
  summarize(source: Session, request: string): Promise<string>;
  inheritFolder?(from: string, to: string): Promise<void>;
}

export function copyRecord(record: MessageRecord, sessionID: string, ids: Map<string, string>, finals?: Set<string>): MessageRecord {
  const info = record.info;
  const messageID = z.string().parse(ids.get(info.id));
  const metadata: NonNullable<Session['metadata']> = { ...info.metadata, openchamberImported: true };
  const prompt = metadata.openchamberPromptID;
  if (isString(prompt)) metadata.openchamberPromptID = ids.get(prompt) ?? prompt;
  return {
    info: { ...info, sessionID, id: messageID, metadata,
      ...info.role === 'assistant' && finals && finals.has(info.id) && { finish: 'stop' as const } },
    parts: record.parts.map(part => {
      const base = { ...part, id: messageID + '_' + part.id, sessionID, messageID };
      if (base.type !== 'tool' || base.state.status === 'pending') return base;
      const state = base.state;
      const meta = { ...state.metadata };
      const ref = meta.openchamberTurnDiff;
      if (isRecord(ref) && isString(ref.turnID)) {
        meta.openchamberTurnDiff = { ...ref, turnID: ids.get(ref.turnID) ?? ref.turnID };
      }
      return { ...base, state: { ...state, metadata: meta, ...state.status === 'completed' && state.attachments && {
        attachments: state.attachments.map(file => ({ ...file, sessionID, messageID, id: messageID + '_' + file.id })),
      } } };
    }),
  };
}

export function createConversationTransfer({ registry, storage, history, summarize, inheritFolder }: Options) {
  const pending = new Set<string>();
  const preparing = storage.catalog.preparingTransfers;
  const notify = (info: CompactionMessage, directory: string) => history.notify([{ type: 'message.updated', properties: { info } }], directory);

  async function boundary(reader: ConversationApi, id: string) {
    history.assertTransferReady(id);
    const status = (await reader.statuses())[id];
    if (status && status.type !== 'idle' || (await reader.get(id)).revert) {
      throw new OpenChamberControlError('Finish the current turn and resolve any pending revert before transferring', 409);
    }
    return (await reader.messages(id, { limit: 1 })).items[0]?.info.id;
  }

  function generate(target: Session, info: CompactionMessage, ordinal: number, sourceID: string, last: string) {
    const save = (notice: CompactionMessage) => storage.saveMessages([{ info: notice, parts: [] }], 0, ordinal);
    save(info);
    storage.runningTransfers.add(target.id);
    const run = async () => {
      const request = await fs.readFile(new URL('./antigravity-compaction-prompt.txt', import.meta.url), 'utf8');
      const adapter = registry.forSession(sourceID);
      const source = await adapter.conversations({}).get(sourceID);
      const reader = adapter.conversations({ directory: source.directory });
      if (!storage.messageInfo(target.id, info.id)) return;
      if (source.model && (source.model.id !== info.model?.id || source.model.providerID !== info.model?.providerID)) {
        info = { ...info, model: source.model };
        save(info);
        notify(info, target.directory);
      }
      if (last !== await boundary(reader, sourceID)) throw new Error('The source conversation changed. Start a new transfer.');
      const context = history.pendingContext(sourceID).find(entry => entry.metadata?.transferCheckpoint)?.text;
      const instruction = context ? request.replace('</openchamber_compaction>', () => context + '\n</openchamber_compaction>') : request;
      const summary = storage.outputs.checkSummary(target.id, (await summarize(source, instruction.trim())).trim());
      if (!summary) throw new Error('The source model returned an empty summary');
      const spans: CheckpointSpan[] = [];
      if (!storage.messageInfo(target.id, info.id)) return;
      return storage.session(target.id, db => {
        const recent = recentAntigravityContext(db, target.id, storage.outputs, undefined, storage.memory.list(target.id, 20), spans);
        const text = checkpointText(summary, recent);
        const completed: CompactionMessage = { ...info, status: 'completed', summary, metadata: {
          transferredFrom: adapter.id, openchamberHistorySpans: spans, openchamberHistoryO200k: checkpointUsage(text, summary, recent, spans),
        } };
        db.transaction(() => {
          history.stageContext(target.id, { origin: 'host', text, description: 'Conversation transfer', metadata: { transferCheckpoint: true } });
          save(completed);
        });
        return completed;
      });
    };
    void run().catch(error => {
      if (!storage.messageInfo(target.id, info.id)) return;
      const failed: CompactionMessage = { ...info, status: 'failed', error: { type: 'TransferFailed', message: error instanceof Error ? error.message : String(error) } };
      save(failed);
      return failed;
    }).finally(() => {
      pending.delete(sourceID);
      storage.runningTransfers.delete(target.id);
    }).then(notice => {
      if (notice) notify(notice, target.directory);
    }).catch(error => console.error('[conversations] Failed to save or publish transfer status', error));
  }

  function retry(target: Session) {
    const record = storage.unfinishedTransfer(target.id);
    if (!record || storage.runningTransfers.has(target.id)) throw new OpenChamberControlError('No failed transfer to retry', 409);
    const sourceID = z.string().parse(record.info.metadata?.sourceID);
    const last = z.string().parse(record.info.metadata?.sourceLastID);
    if (pending.has(sourceID)) throw new OpenChamberControlError('Transfer already in progress', 409);
    const attempt = Number(record.info.metadata?.transferAttempt ?? 0) + 1;
    const info: CompactionMessage = { ...record.info, status: 'running', metadata: { ...record.info.metadata, transferAttempt: attempt } };
    delete info.error;
    generate(target, info, record.ordinal, sourceID, last);
    pending.add(sourceID);
    notify(info, target.directory);
  }

  async function copyHistory(reader: ConversationApi, id: string, last: string, target: Session) {
    const ids = new Map<string, string>();
    let cursor: string | undefined;
    let stamp = 0;
    const finals = reader.finalReplyIDs?.(id);
    do {
      const page = await reader.messages(id, { order: 'asc', limit: 100, cursor });
      const offset = ids.size;
      for (const [i, record] of page.items.entries()) {
        if (record.parts.some(p => p.type === 'tool' && p.state.status !== 'pending' && p.state.metadata?.openchamberContentShell)) {
          page.items[i] = await reader.message(id, record.info.id);
        }
        stamp = Math.max(stamp + 1, record.info.time.created);
        ids.set(record.info.id, createMessageId(stamp));
      }
      storage.session(target.id, db => db.transaction(() =>
        storage.saveMessages(page.items.map(item => copyRecord(item, target.id, ids, finals)), 0, offset)));
      cursor = page.cursor.next;
    } while (cursor);
    if (last !== await boundary(reader, id)) throw new OpenChamberControlError('Conversation changed during transfer', 409);
    storage.copyDiffs(id, target.id, ids);
    storage.outputs.fork(id, target.id, ids);
    storage.copyMemory(id, target.id);
    return { ordinal: ids.size, now: Math.max(Date.now(), stamp + 1) };
  }

  async function start(id: string) {
    const adapter = registry.forSession(id);
    if (pending.has(id)) throw new OpenChamberControlError('Transfer already in progress', 409);
    pending.add(id);
    try {
      const source = await adapter.conversations({}).get(id);
      const directory = source.directory;
      const reader = adapter.conversations({ directory });
      const backendID = adapter.id === 'antigravity' ? 'opencode' : 'antigravity';
      const destination = registry.forInput({ backendID }).conversations({ directory });
      const last = await boundary(reader, id);
      if (!last) throw new OpenChamberControlError('No history to transfer', 409);
      const title = nextForkTitle({ id, title: source.title, forkedFromId: source.fork?.sessionID ?? null }, storage.catalog.forkTitleEntries()) ?? source.title;
      const targetID = backendID === 'opencode' ? SessionID.create() : `ses_ag_${randomUUID().replaceAll('-', '')}`;
      preparing.add(targetID);
      let target: Session | undefined;
      try {
        target = await destination.create({ id: targetID, title, directory });
        const { ordinal, now } = await copyHistory(reader, id, last, target);
        await inheritFolder?.(id, target.id);
        generate(target, {
          id: createMessageId(now), sessionID: target.id, role: 'compaction', time: { created: now },
          reason: 'manual', status: 'running', summary: '', metadata: { transferredFrom: adapter.id, sourceID: id, sourceLastID: last },
          ...source.model && { model: source.model },
        }, ordinal, id, last);
      } catch (error) {
        if (target) await destination.remove(target.id);
        throw error;
      } finally {
        preparing.delete(targetID);
      }
      history.notify([{ type: 'session.created', properties: { info: target } }], target.directory);
      return target;
    } catch (error) {
      pending.delete(id);
      throw error;
    }
  }
  return { start, retry, assertReady: history.assertTransferReady };
}
