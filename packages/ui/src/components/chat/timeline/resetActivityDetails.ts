import type { TimelineRow } from '../lib/turns/timelineRows';
import { resetMessageDetails } from '../message/messageExpansionCache';

export function resetActivityDetails(row: TimelineRow, rows: readonly TimelineRow[]): string[] {
    const groups = row.kind === 'turn-fold' ? [row] : rows.filter(candidate =>
        candidate.kind === 'turn-fold' && candidate.entry.key === row.entry.key);
    const collapsedKeys: string[] = [];
    for (const group of groups) {
        if (group.kind !== 'turn-fold') continue;
        resetMessageDetails(group.messages.values());
        collapsedKeys.push(group.key);
    }
    return collapsedKeys;
}
