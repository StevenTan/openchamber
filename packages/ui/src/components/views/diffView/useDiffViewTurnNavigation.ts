import type { TurnDiffTarget } from '../useTurnDiffTarget';
import React from 'react';
import { findRepoFile, toAbsoluteFilePath } from '@/lib/path-utils';
import type { useUIStore } from '@/stores/useUIStore';
import type { TurnSnapshotDiff } from '../turnSnapshotDiff';
import type { DiffScope } from './types';

interface DiffViewTurnNavigationOptions {
    visible: boolean;
    activeDiffScope: DiffScope;
    setDisplayFile: React.Dispatch<React.SetStateAction<string | null>>;
    setDisplayFileStaged: React.Dispatch<React.SetStateAction<boolean>>;
    shouldPinAfterAlignRef: React.RefObject<boolean>;
    pendingScrollTargetRef: React.RefObject<string | null>;
    setExpandedFiles: React.Dispatch<React.SetStateAction<Set<string>>>;
    setScrollRequestNonce: React.Dispatch<React.SetStateAction<number>>;
    pendingTurnDiffFile: ReturnType<typeof useUIStore.getState>['pendingTurnDiffFile'];
    setPendingTurnDiffFile: ReturnType<typeof useUIStore.getState>['setPendingTurnDiffFile'];
    turnDiffSettled: boolean;
    rootDirectory: string | undefined;
    lastTurnDiffs: TurnSnapshotDiff[];
    setOpenedTurn: (target: TurnDiffTarget) => void;
}

export function useDiffViewTurnNavigation({
    visible, activeDiffScope, setDisplayFile, setDisplayFileStaged, shouldPinAfterAlignRef,
    pendingScrollTargetRef, setExpandedFiles, setScrollRequestNonce, pendingTurnDiffFile,
    setPendingTurnDiffFile, turnDiffSettled, rootDirectory, lastTurnDiffs, setOpenedTurn,
}: DiffViewTurnNavigationOptions) {
    const revealListedFile = React.useCallback((path: string) => {
        setDisplayFile(path);
        setDisplayFileStaged(false);
        shouldPinAfterAlignRef.current = true;
        pendingScrollTargetRef.current = path;
        setExpandedFiles(new Set([path]));
        setScrollRequestNonce((value) => value + 1);
    }, [setExpandedFiles]);

    // Wait for the selected capture before revealing its requested file.
    React.useEffect(() => {
        if (!pendingTurnDiffFile || !visible) return;
        if (!turnDiffSettled || activeDiffScope !== 'turn') return;
        setOpenedTurn({ sessionId: pendingTurnDiffFile.sessionId, turnId: pendingTurnDiffFile.turnId, directory: pendingTurnDiffFile.directory, fileDiffs: pendingTurnDiffFile.fileDiffs });
        setPendingTurnDiffFile(null);
        if (pendingTurnDiffFile.overview) return;
        const file = toAbsoluteFilePath(rootDirectory, pendingTurnDiffFile.file);
        const path = findRepoFile(file, rootDirectory, lastTurnDiffs.flatMap((diff) => diff.file ?? []));
        const listed = lastTurnDiffs.find(diff => diff.file === path && (!pendingTurnDiffFile.entryID || diff.entryID === pendingTurnDiffFile.entryID));
        if (listed?.file) {
            revealListedFile(listed.entryKey ?? listed.file);
            return;
        }
    }, [activeDiffScope, lastTurnDiffs, pendingTurnDiffFile, revealListedFile, rootDirectory, setPendingTurnDiffFile, turnDiffSettled, visible, setOpenedTurn]);

}
