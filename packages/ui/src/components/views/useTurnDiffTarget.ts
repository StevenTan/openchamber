import React from 'react';
import type { TurnDiffReference } from '@openchamber/sdk/agent-backends';

export interface TurnDiffTarget {
    sessionId: string | null;
    turnId?: string;
    directory?: string;
    file?: string;
    entryID?: string;
    fileDiffs?: TurnDiffReference[];
}
type WorkspaceMode = 'working' | 'branch' | 'commit' | 'pr';

export function useTurnDiffTarget(ownerSessionId: string | null) {
    const [state, setState] = React.useState<{ ownerSessionId: string | null; target: TurnDiffTarget | null; workspaceMode: WorkspaceMode }>({ ownerSessionId, target: null, workspaceMode: 'working' });
    React.useEffect(() => {
        setState(current => current.ownerSessionId === ownerSessionId ? current : { ownerSessionId, target: null, workspaceMode: 'working' });
    }, [ownerSessionId]);
    const open = React.useCallback((target: TurnDiffTarget) => setState({ ownerSessionId, target, workspaceMode: 'working' }), [ownerSessionId]);
    const close = React.useCallback((workspaceMode: WorkspaceMode = 'working') => setState({ ownerSessionId, target: null, workspaceMode }), [ownerSessionId]);
    return { target: state.ownerSessionId === ownerSessionId ? state.target : null, workspaceMode: state.ownerSessionId === ownerSessionId ? state.workspaceMode : 'working' as const, open, close };
}
export type TurnDiffView = ReturnType<typeof useTurnDiffTarget>;
