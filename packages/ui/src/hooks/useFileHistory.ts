import React from 'react';
import type { TurnDiffReference } from '@openchamber/sdk/agent-backends';
import { turnDiffClient } from '@/lib/agent/turn-diffs';
import { useI18n } from '@/lib/i18n';
import type { TurnSnapshotDiff } from '@/components/views/turnSnapshotDiff';

const EMPTY: TurnSnapshotDiff[] = [];

export function useFileHistory(sessionID: string | null, directory: string | undefined, references: readonly TurnDiffReference[], enabled: boolean, entryKeys: ReadonlySet<string>, refreshKey?: string) {
    const { t } = useI18n();
    const [attempt, retry] = React.useReducer(value => value + 1, 0);
    const encodedReferences = JSON.stringify(references);
    const stableReferences = React.useMemo<readonly TurnDiffReference[]>(() => JSON.parse(encodedReferences), [encodedReferences]);
    const key = JSON.stringify([sessionID, directory, stableReferences, attempt, refreshKey]);
    const [result, setResult] = React.useState<{ key: string; diffs: TurnSnapshotDiff[]; error: string | null } | null>(null);
    React.useEffect(() => {
        if (!enabled || !sessionID) return;
        let cancelled = false;
        const read = stableReferences.map(async reference => {
            if (!reference.turnID || reference.error) throw new Error(t('diffView.state.turnDiffUnavailable'));
            const record = await turnDiffClient.read(sessionID, reference.turnID, directory);
            if (record.unavailable || record.error) throw new Error(t('diffView.state.turnDiffUnavailable'));
            return record.entries.map(entry => ({ ...entry, turnId: record.turnID, entryKey: JSON.stringify([sessionID, record.turnID, entry.entryID]) }));
        });
        void Promise.allSettled(read).then(results => {
            if (cancelled) return;
            setResult({ key, diffs: results.flatMap(result => result.status === 'fulfilled' ? result.value : []),
                error: results.some(result => result.status === 'rejected') ? t('diffView.state.turnDiffUnavailable') : null });
        });
        return () => { cancelled = true; };
    }, [directory, enabled, key, stableReferences, sessionID, t]);
    const own = result?.key === key ? result : null;
    const readEntry = React.useCallback(async (entry: TurnSnapshotDiff) => {
        const record = await turnDiffClient.entry(sessionID!, entry.turnId!, entry.entryID!, directory);
        return { ...entry, ...record };
    }, [directory, sessionID]);
    React.useEffect(() => {
        if (!enabled || !own) return;
        let cancelled = false;
        const pending = own.diffs.filter(entry => entryKeys.has(entry.entryKey!) && entry.patch === undefined && !entry.patchOmitted && !entry.error);
        if (pending.length === 0) return;
        void Promise.all(pending.map(async entry => {
            try { return await readEntry(entry); }
            catch { return { ...entry, error: t('diffView.state.failedToLoadDiff') }; }
        })).then(entries => {
            if (cancelled) return;
            const loaded = new Map(entries.map(entry => [entry.entryID, entry]));
            setResult(current => current?.key === key ? { ...current, diffs: current.diffs.map(entry => loaded.get(entry.entryID) ?? entry) } : current);
        });
        return () => { cancelled = true; };
    }, [enabled, entryKeys, key, own, readEntry, t]);
    const retryEntry = React.useCallback((entryKey: string) => {
        setResult(current => current?.key === key ? { ...current, diffs: current.diffs.map(entry => {
            if (entry.entryKey !== entryKey) return entry;
            const { error: _error, ...retry } = entry;
            return retry;
        }) } : current);
    }, [key]);
    return { diffs: own?.diffs ?? EMPTY, count: own ? own.diffs.length : null, loaded: own !== null, settled: own !== null, error: own?.error ?? null, retry, readEntry, retryEntry };
}
