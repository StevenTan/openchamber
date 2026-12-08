import type { FileNode } from '@openchamber/sdk/agent-backends';

/** One file's persisted net change within a turn. */
export type TurnSnapshotDiff = {
    file?: string;
    turnId?: string;
    error?: string;
    status?: string;
    patch?: string;
    additions?: number;
    deletions?: number;
    entryID?: string;
    entryKey?: string;
    patchOmitted?: 'size' | 'expired';
    beforeNode?: FileNode;
    afterNode?: FileNode;
};

export const statusToGitCode = (status?: string): string => {
    if (status === 'added') return 'A';
    if (status === 'deleted') return 'D';
    return 'M';
};
