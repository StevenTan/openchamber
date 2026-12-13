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
    const selectionKey = JSON.stringify([sessionID, directory, stableReferences[0]?.turnID]);
    const [result, setResult] = React.useState<{ key: string; selectionKey: string; diffs: TurnSnapshotDiff[]; loading: ReadonlySet<string>; action?: 'undo' | 'reapply'; error: string | null } | null>(null);
    React.useEffect(() => {
        if (!enabled || !sessionID) return;
        let cancelled = false;
        const read = stableReferences.map(async reference => {
            if (!reference.turnID || reference.error) throw new Error(t('diffView.state.turnDiffUnavailable'));
            const record = await turnDiffClient.read(sessionID, reference.turnID, directory);
            if (record.unavailable || record.error) throw new Error(t('diffView.state.turnDiffUnavailable'));
            return record;
        });
        void Promise.allSettled(read).then(results => {
            if (cancelled) return;
            const records = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []).sort((a, b) => a.sequence - b.sequence);
            setResult({ key, selectionKey, diffs: records.flatMap(record => record.entries.map(entry => ({ ...entry, turnId: record.turnID, entryKey: JSON.stringify([sessionID, record.turnID, entry.entryID]) }))), loading: new Set(), action: records.at(-1)?.action,
                error: results.some(result => result.status === 'rejected') ? t('diffView.state.turnDiffUnavailable') : null });
        });
        return () => { cancelled = true; };
    }, [directory, enabled, key, selectionKey, stableReferences, sessionID, t]);
    const own = result?.key === key ? result : null;
    const readEntry = React.useCallback(async (entry: TurnSnapshotDiff) => {
        const record = await turnDiffClient.entry(sessionID!, entry.turnId!, entry.entryID!, directory);
        return { ...entry, ...record };
    }, [directory, sessionID]);
    React.useEffect(() => {
        if (!enabled || !own) return;
        const pending = own.diffs.filter(entry => entryKeys.has(entry.entryKey!) && !own.loading.has(entry.entryKey!) && entry.patch === undefined && !entry.patchOmitted && !entry.error);
        if (pending.length === 0) return;
        setResult(current => current?.key === key ? { ...current, loading: new Set([...current.loading, ...pending.map(entry => entry.entryKey!)]) } : current);
        pending.forEach(async entry => {
            const loaded = await readEntry(entry).catch(() => ({ ...entry, error: t('diffView.state.failedToLoadDiff') }));
            setResult(current => {
                if (current?.key !== key) return current;
                const loading = new Set(current.loading);
                loading.delete(entry.entryKey!);
                return { ...current, loading, diffs: current.diffs.map(item => item.entryKey === entry.entryKey ? loaded : item) };
            });
        });
    }, [enabled, entryKeys, key, own, readEntry, t]);
    const retryEntry = React.useCallback((entryKey: string) => {
        setResult(current => current?.key === key ? { ...current, diffs: current.diffs.map(entry => {
            if (entry.entryKey !== entryKey) return entry;
            const { error: _error, ...retry } = entry;
            return retry;
        }) } : current);
    }, [key]);
    const apply = React.useCallback(async (turnID: string, action: 'undo' | 'reapply') => {
        const result = await turnDiffClient.apply(sessionID!, turnID, action, directory);
        if (result.status === 'success') setResult(current => current?.key === key ? { ...current, action: result.action } : current);
        return result;
    }, [directory, key, sessionID]);
    const summaries = result?.selectionKey === selectionKey ? result.diffs : EMPTY;
    return { diffs: own?.diffs ?? EMPTY, summaries, action: own?.action, apply, count: own ? own.diffs.length : null, loaded: own !== null, settled: own !== null, error: own?.error ?? null, retry, readEntry, retryEntry, selectionKey };
}
