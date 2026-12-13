import path from 'node:path';
import fsPromises from 'node:fs/promises';
import { OpenCode } from '@opencode/client';
import { z } from 'zod';

import { createMessageSearchIndexer } from './indexer.js';
import type { IndexerClient, IndexerOptions } from './indexer.js';
import { loadSqliteOpener } from './sqlite.js';
import type { SqliteOpener } from './sqlite.js';
import { buildSnippet, openMessageSearchStore, toMatchExpression, toSearchTerms } from './store.js';
import type { GlobalMessageStreamHub } from '../event-stream/global-hub.js';
import { applyOwnedArchiveState } from '../opencode/proxy.js';
import { isMessageSearchEnabled, type SettingsDocument } from '../settings/settings-helpers.js';
import type { SearchOptions, SessionSearchOptions } from './contracts.js';

const INDEX_FILE = 'message-search.sqlite';
const REASONING_META_KEY = 'reasoning';
const INDEX_FILE_SUFFIXES = ['', '-wal', '-shm'];
const MAX_LIMIT = 200;

const envelopeSchema = z.object({ directory: z.string().nullish() });
const payloadDirectorySchema = z.object({ properties: z.object({ directory: z.string() }) });

interface MessageSearchRuntimeOptions extends Pick<IndexerOptions, 'getArchivedSessions' | 'logger'> {
  dataDir: string;
  getAntigravity?: () => IndexerOptions['antigravity'];
  buildOpenCodeUrl: (path: string, prefixOverride: string) => string;
  getOpenCodeAuthHeaders: () => Record<string, string>;
  globalEventHub: Pick<GlobalMessageStreamHub, 'subscribeEvent' | 'subscribeStatus'> & Partial<Pick<GlobalMessageStreamHub, 'isConnected'>>;
  readSettings: () => Promise<SettingsDocument>;
}

const hasMessage = (error: unknown): error is { message: unknown } =>
  error != null && 'message' in Object(error);

export const createMessageSearchRuntime = ({
  dataDir,
  getAntigravity,
  buildOpenCodeUrl,
  getOpenCodeAuthHeaders,
  globalEventHub,
  getArchivedSessions = async () => null,
  readSettings,
  logger = console,
}: MessageSearchRuntimeOptions) => {
  const indexPath = path.join(dataDir, INDEX_FILE);
  const open = loadSqliteOpener();
  let enabled = false;
  let reasoning = false;
  let engine: ReturnType<typeof startEngine> | null = null;
  let failed = false;
  let transition = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    const run = transition.then(work);
    transition = run.catch((error) => {
      logger.warn?.('[message-search]', (hasMessage(error) ? error.message : undefined) ?? error);
    });
    return run;
  };

  const createClient = (directory: string): IndexerClient => {
    const headers = { ...getOpenCodeAuthHeaders() };
    if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
    return OpenCode.make({ baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''), headers });
  };

  const reconcileReasoning = (store: ReturnType<typeof openMessageSearchStore>) => {
    const indexed = store.readMeta(REASONING_META_KEY) === '1';
    if (reasoning && !indexed) {
      store.rereadAssistantRecords();
      store.writeMeta(REASONING_META_KEY, '1');
      return true;
    }
    if (!reasoning) {
      store.deleteRole('reasoning');
      store.writeMeta(REASONING_META_KEY, '0');
    }
    return false;
  };

  const startEngine = (open: SqliteOpener, antigravity: IndexerOptions['antigravity']) => {
    const store = openMessageSearchStore(open(indexPath));
    reconcileReasoning(store);
    const indexer = createMessageSearchIndexer({ store, createClient, antigravity, includeReasoning: () => reasoning, getArchivedSessions, applyOwnedArchiveState, logger });
    indexer.backfillAntigravity();
    const unsubscribeEvents = globalEventHub.subscribeEvent((event) => {
      const envelope = envelopeSchema.safeParse(event);
      const directory = envelope.success && envelope.data.directory !== 'global' ? envelope.data.directory ?? '' : '';
      for (const payload of event?.translated?.() ?? []) {
        const own = payloadDirectorySchema.safeParse(payload);
        indexer.processPayload(payload, directory || (own.success ? own.data.properties.directory : ''));
      }
      indexer.processArchiveEvent(event?.payload);
    });
    const unsubscribeStatus = globalEventHub.subscribeStatus((status) => {
      if (status?.type === 'connect') indexer.onConnected();
    });
    if (globalEventHub.isConnected?.()) indexer.onConnected();
    return {
      store,
      indexer,
      stop: async () => {
        unsubscribeEvents?.();
        unsubscribeStatus?.();
        indexer.stop();
        await indexer.idle();
        store.close();
      },
    };
  };

  const apply = async () => {
    if (enabled && !engine && open) {
      try {
        const antigravity = getAntigravity?.();
        await antigravity?.ready;
        engine = startEngine(open, antigravity);
        failed = false;
      } catch (error) {
        failed = true;
        logger.warn?.('[message-search] index unavailable:', (hasMessage(error) ? error.message : undefined) ?? error);
      }
    } else if (!enabled && engine) {
      const running = engine;
      engine = null;
      await running.stop();
    }
  };

  const indexSize = async () => {
    let bytes = 0;
    for (const suffix of INDEX_FILE_SUFFIXES) {
      const stat = await fsPromises.stat(`${indexPath}${suffix}`).catch(() => null);
      if (stat) bytes += stat.size;
    }
    return bytes;
  };

  if (open) {
    void enqueue(async () => {
      const settings = await readSettings();
      enabled = isMessageSearchEnabled(settings);
      reasoning = settings.messageSearchReasoningEnabled === true;
      await apply();
    });
  }

  return {
    supported: Boolean(open),

    setEnabled: (next: boolean) => enqueue(async () => {
      enabled = next === true;
      await apply();
    }),

    setReasoningEnabled: (next: boolean) => enqueue(async () => {
      reasoning = next === true;
      if (engine && reconcileReasoning(engine.store)) {
        engine.indexer.backfillAntigravity();
        if (globalEventHub.isConnected?.()) engine.indexer.onConnected();
      }
    }),

    deleteIndex: () => enqueue(async () => {
      if (engine) {
        const running = engine;
        engine = null;
        await running.stop();
      }
      for (const suffix of INDEX_FILE_SUFFIXES) {
        await fsPromises.rm(`${indexPath}${suffix}`, { force: true });
      }
      await apply();
    }),

    search: ({ query, sessionId, directories, directoryRoots, role, includeReasoning, lifecycle = 'all', before, limit, order }: SearchOptions) => {
      if (!engine) return null;
      const match = toMatchExpression(query);
      if (!match) return { status: 'query-too-short' as const, hits: [] };
      const size = Math.min(Math.max(1, limit), MAX_LIMIT);
      const hits = engine.store.search({
        match,
        sessionId,
        directories,
        directoryRoots,
        role,
        includeReasoning: reasoning && includeReasoning !== false,
        lifecycle,
        before,
        limit: size + 1,
        order,
      });
      const terms = toSearchTerms(query);
      const page = hits.slice(0, size);
      const last = page[page.length - 1];
      return {
        status: 'ok' as const,
        hits: page.map((hit) => ({
          id: hit.id,
          sessionId: hit.sessionId,
          role: hit.role,
          createdAt: hit.createdAt,
          sessionTitle: hit.sessionTitle,
          directory: hit.directory,
          archived: hit.archivedAt !== null,
          snippet: buildSnippet(hit.text, terms),
        })),
        next: hits.length > size && last ? { createdAt: last.createdAt, id: last.rowId } : null,
        index: engine.indexer.status(),
      };
    },

    searchSessions: ({ query, directories, role, includeReasoning, lifecycle = 'all', before, limit, exclude = [] }: SessionSearchOptions) => {
      if (!engine) return null;
      const match = toMatchExpression(query);
      if (!match) return { status: 'query-too-short' as const, hits: [] };
      const size = Math.min(Math.max(1, limit), 100);
      const result = engine.store.searchSessions({ match, directories, role, includeReasoning: reasoning && includeReasoning !== false, lifecycle, before, limit: size + 1, exclude, withTotals: !before });
      const terms = toSearchTerms(query);
      const page = result.hits.slice(0, size);
      const last = page.at(-1);
      return {
        status: 'ok',
        hits: page.map((hit) => ({
          sessionId: hit.sessionId,
          sessionTitle: hit.sessionTitle,
          directory: hit.directory,
          archived: hit.archivedAt !== null,
          messageId: hit.messageId,
          role: hit.role,
          createdAt: hit.createdAt,
          snippet: buildSnippet(hit.text, terms),
          matchCount: hit.matchCount,
        })),
        next: result.hits.length > size && last ? { createdAt: last.createdAt, sessionId: last.sessionId } : null,
        totals: result.totals,
        index: engine.indexer.status(),
      };
    },

    status: async () => {
      if (!open) return { state: 'unsupported', sizeBytes: 0, index: null };
      await transition;
      const sizeBytes = await indexSize();
      if (engine) return { state: 'on', sizeBytes, index: engine.indexer.status() };
      return { state: enabled && failed ? 'failed' : 'off', sizeBytes, index: null };
    },

    stop: () => enqueue(async () => {
      enabled = false;
      await apply();
    }),
  };
};
