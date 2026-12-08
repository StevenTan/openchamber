import React from 'react';
import type { TurnDiffReference } from '@openchamber/sdk/agent-backends';
import { latestTurnDiffReference, turnDiffReferences } from '@/lib/opencode/turn-file-diffs';
import { useSessionMessagesSelector, useSessionStatus } from '@/sync/sync-context';
import { projectTurnRecords } from '@/components/chat/lib/turns/projectTurnRecords';
import { useFileHistory } from '@/hooks/useFileHistory';

const EMPTY_KEYS = new Set<string>();

/** Reads a persisted turn patch; transcript metadata supplies only its reference and revision. */
export function useTurnFileDiffs(sessionId: string | null, directory: string | undefined, { enabled, turnId, entryKeys = EMPTY_KEYS, fileDiffs }: { enabled: boolean; turnId?: string; entryKeys?: ReadonlySet<string>; fileDiffs?: readonly TurnDiffReference[] }) {
    const selection = useSessionMessagesSelector(enabled && !fileDiffs ? sessionId ?? '' : '', directory, React.useCallback((messages, state) => {
        const entries = messages.map((info) => ({ info, parts: state.part[info.id] ?? [] }));
        const turn = turnId ? undefined : projectTurnRecords(entries, { showTurnChangedFiles: false, mergeHiddenUserTurns: true }).turns.at(-1);
        const reference = turnId ? turnDiffReferences(entries).find((entry) => entry.turnID === turnId) : turn ? latestTurnDiffReference(turn.assistantMessages) : undefined;
        return { turnId: turnId ?? reference?.turnID ?? turn?.turnId ?? '', revision: reference?.revision ?? 0, captureError: reference?.error ?? '' };
    }, [turnId]), (left, right) => left.turnId === right.turnId && left.revision === right.revision && left.captureError === right.captureError, true);
    const status = useSessionStatus(enabled ? sessionId ?? '' : '', directory)?.type;
    const references = React.useMemo(() => selection.turnId ? [{ turnID: selection.turnId, revision: selection.revision, error: selection.captureError || undefined }] : [], [selection]);
    return useFileHistory(sessionId, directory, fileDiffs ?? references, enabled, entryKeys, status);
}
