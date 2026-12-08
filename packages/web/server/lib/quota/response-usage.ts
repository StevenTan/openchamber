import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { quotaDirectory, readQuotaJson, configurationSnapshotPath, quotaResponseSupport } from './configurations.js';
import { isMissingFileError } from '../share-pages/file-errors.js';
import type { QuotaConfiguration } from './configurations.js';
import type { UsageWindow } from './utils/contracts.js';
import { toUsageWindow, resolveWindowLabel, buildResult } from './utils/index.js';

export function parseCodexUsageHeaders(headers: Headers, now = Date.now()) {
  const number = (name: string) => {
    const value = headers.get(name);
    if (value === null || value.trim() === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const window = (name: string) => {
    const prefix = `x-codex-${name}`;
    const used = number(`${prefix}-used-percent`);
    const minutes = number(`${prefix}-window-minutes`);
    if (used === null || minutes === null || minutes === 0) return null;
    const resetAt = number(`${prefix}-reset-at`);
    const resetAfter = number(`${prefix}-reset-after-seconds`);
    return {
      used_percent: used,
      limit_window_seconds: minutes * 60,
      reset_at: resetAt ?? (resetAfter === null ? null : now / 1000 + resetAfter),
    };
  };
  const primary = window('primary');
  const secondary = window('secondary');
  return primary || secondary ? { primary_window: primary, secondary_window: secondary } : null;
}

interface CodexEventWindow { used_percent: number; window_minutes?: number | null; reset_at?: number | null }
function parseCodexUsageEvent(frame: string) {
  if (!frame.includes('"codex.rate_limits"')) return null;
  const event: { type: string; rate_limits?: { primary?: CodexEventWindow | null; secondary?: CodexEventWindow | null }; metered_limit_name?: string | null; limit_name?: string | null } = JSON.parse(frame);
  const limitName = event.metered_limit_name ?? event.limit_name ?? 'codex';
  if (event.type !== 'codex.rate_limits' || limitName.trim().toLowerCase() !== 'codex') return null;
  const window = (value: CodexEventWindow | null | undefined) => {
    if (!value || !Number.isFinite(value.used_percent) || value.used_percent < 0 || !value.window_minutes || value.window_minutes < 0) return null;
    return { used_percent: value.used_percent, limit_window_seconds: value.window_minutes * 60, reset_at: value.reset_at ?? null };
  };
  const primary = window(event.rate_limits?.primary);
  const secondary = window(event.rate_limits?.secondary);
  return primary || secondary ? { primary_window: primary, secondary_window: secondary } : null;
}

const windowSchema = z.object({ used_percent: z.number().finite().nonnegative(), limit_window_seconds: z.number().finite().positive(), reset_at: z.number().finite().nullable() });
const snapshotSchema = z.object({ revision: z.string(), observedAt: z.number().finite(), data: z.object({ rate_limit: z.object({ primary_window: windowSchema.nullable(), secondary_window: windowSchema.nullable() }) }) });

export const fetchResponseQuota = (configuration: QuotaConfiguration) => {
  const identity = { providerId: configuration.id, providerName: configuration.name };
  if (!quotaResponseSupport() || configuration.templateId !== 'codex') return buildResult({ ...identity, ok: false, configured: true, error: 'Provider response usage is unavailable for this template in this runtime' });
  if (configuration.providerId === null) return buildResult({ ...identity, ok: false, configured: false, error: 'Not configured' });
  const raw = readQuotaJson(configurationSnapshotPath(configuration.id));
  const snapshot = raw === null ? null : snapshotSchema.parse(raw);
  const windows: Record<string, UsageWindow> = {};
  if (snapshot?.revision === configuration.revision) {
    for (const window of [snapshot.data.rate_limit.primary_window, snapshot.data.rate_limit.secondary_window]) {
      if (!window) continue;
      windows[resolveWindowLabel(window.limit_window_seconds)] = toUsageWindow({ usedPercent: window.used_percent, windowSeconds: window.limit_window_seconds, resetAt: window.reset_at === null ? null : window.reset_at * 1000 });
    }
  }
  const result = buildResult({ ...identity, ok: true, configured: true, usage: { windows } });
  return snapshot?.revision === configuration.revision ? { ...result, fetchedAt: snapshot.observedAt } : result;
};

interface UsageEvent { request: object; model: { providerID: string }; response: { headers: Headers } }
interface UsageEvents {
  'http.request': UsageEvent;
  'http.response': UsageEvent;
  'experimental.ws.receive': { model: { providerID: string }; frame: string };
}
interface UsageContext { session: { hook<Name extends keyof UsageEvents>(name: Name, run: (event: UsageEvents[Name]) => void): Promise<{ readonly dispose: () => Promise<void> }> } }
function observeUsage(ctx: UsageContext, directory: string, io: { fs: typeof fs; path: typeof path; uuid: typeof randomUUID }) {
  const requests = new WeakMap<object, QuotaConfiguration[]>();
  const read = (): QuotaConfiguration[] => {
    try { return JSON.parse(io.fs.readFileSync(io.path.join(directory, 'configurations.json'), 'utf8')).configurations; }
    catch (error) { if (isMissingFileError(error)) return []; throw error; }
  };
  const save = (configurations: QuotaConfiguration[], rateLimit: NonNullable<ReturnType<typeof parseCodexUsageHeaders>>) => {
    for (const configuration of configurations) {
      if (configuration.templateId !== 'codex') continue;
      const target = io.path.join(directory, 'snapshots', `${configuration.id}.json`);
      io.fs.mkdirSync(io.path.dirname(target), { recursive: true, mode: 0o700 });
      const temporary = `${target}.${io.uuid()}.tmp`;
      try {
        io.fs.writeFileSync(temporary, JSON.stringify({ revision: configuration.revision, observedAt: Date.now(), data: { rate_limit: rateLimit } }), { mode: 0o600 });
        io.fs.renameSync(temporary, target);
      } finally { io.fs.rmSync(temporary, { force: true }); }
    }
  };
  return Promise.all([
    ctx.session.hook('http.request', (event) => {
      try {
        const configurations = read().filter((entry) => entry.source === 'provider' && entry.providerId === event.model.providerID);
        if (configurations.length) requests.set(event.request, configurations);
      } catch { console.warn('[quota] Could not read usage configurations'); }
    }),
    ctx.session.hook('http.response', (event) => {
      const configurations = requests.get(event.request);
      if (!configurations) return;
      try {
        const rateLimit = parseCodexUsageHeaders(event.response.headers);
        if (!rateLimit) return;
        const current = read();
        save(configurations.filter((configuration) => current.some((entry) => entry.id === configuration.id && entry.revision === configuration.revision)), rateLimit);
      } catch { console.warn('[quota] Could not save provider usage'); }
    }),
    ctx.session.hook('experimental.ws.receive', (event) => {
      try {
        const rateLimit = parseCodexUsageEvent(event.frame);
        if (!rateLimit) return;
        save(read().filter((entry) => entry.source === 'provider' && entry.providerId === event.model.providerID), rateLimit);
      } catch { console.warn('[quota] Could not save provider usage'); }
    }),
  ]);
}

export const materializeQuotaUsagePlugin = async ({ fsPromises, instanceDir }: { fsPromises: typeof import('node:fs/promises'); instanceDir: string }) => {
  const directory = path.join(instanceDir, 'openchamber-quota-usage');
  await fsPromises.mkdir(directory, { recursive: true });
  await fsPromises.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: 'openchamber-quota-usage', type: 'module', main: './index.js' }));
  const source = `import fs from 'node:fs';\nimport path from 'node:path';\nimport { randomUUID } from 'node:crypto';\nconst isMissingFileError = ${isMissingFileError.toString()};\n${parseCodexUsageHeaders.toString()}\n${parseCodexUsageEvent.toString()}\n${observeUsage.toString()}\nexport default { id: 'openchamber-quota-usage', async setup(ctx) { await observeUsage(ctx, ${JSON.stringify(quotaDirectory())}, { fs, path, uuid: randomUUID }); } };\n`;
  const target = path.join(directory, 'index.js');
  const temporary = `${target}.${randomUUID()}.tmp`;
  try { await fsPromises.writeFile(temporary, source); await fsPromises.rename(temporary, target); }
  finally { await fsPromises.rm(temporary, { force: true }); }
  return directory;
};
