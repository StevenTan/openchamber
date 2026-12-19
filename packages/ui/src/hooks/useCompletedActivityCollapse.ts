import React from 'react';
import { resetActivityDetails } from '@/components/chat/timeline/resetActivityDetails';
import type { RenderRow } from '@/components/chat/timeline/types';
import type { useTurnExpansion } from '@/components/chat/timeline/useTurnExpansion';

export function useCompletedActivityCollapse(
    sessionIsWorking: boolean,
    row: Extract<RenderRow, { kind: 'turn-activity' }> | undefined,
    rows: readonly RenderRow[],
    toggleTurnActivity: ReturnType<typeof useTurnExpansion>['toggleTurnActivity'],
) {
    const workingActivity = React.useRef<string | null>(null);
    React.useLayoutEffect(() => {
        if (!row) return;
        const last = row.entry.turn.assistantMessages.at(-1)?.info;
        if (last?.role !== 'assistant') return;
        if (sessionIsWorking && last.finish !== 'stop') {
            workingActivity.current = row.key;
            return;
        }
        if (sessionIsWorking || last.finish !== 'stop' || workingActivity.current !== row.key) return;
        workingActivity.current = null;
        if (row.expanded) toggleTurnActivity(row.key, false, resetActivityDetails(row, rows));
    }, [sessionIsWorking, row, rows, toggleTurnActivity]);
}
