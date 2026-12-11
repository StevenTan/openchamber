import React from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { TimelineMessageRow } from '@/components/chat/lib/turns/timelineRows';
import { REVEAL_ACTIVITY_ROW, type ActivityTarget } from '@/components/chat/timeline/activityGroupNavigation';

export function useActivityGroupNavigation(
    element: HTMLDivElement | null,
    groupKey: string,
    rows: readonly TimelineMessageRow[],
    virtualizer: Virtualizer<HTMLDivElement, Element>,
) {
    React.useEffect(() => {
        if (!element) return;
        const reveal = (event: Event) => {
            // SAFETY: REVEAL_ACTIVITY_ROW is dispatched with ActivityTarget by revealActivityRow.
            const { messageId, slice, groups, reasoning } = (event as CustomEvent<ActivityTarget>).detail;
            if (!groups.includes(groupKey)) return;
            const selector = reasoning ? `[data-reasoning-message-id="${messageId}"]`
                : slice ? `[data-message-id="${messageId}"][data-message-slice="${slice}"]` : `[data-message-id="${messageId}"]`;
            const target = element.querySelector<HTMLElement>(selector);
            if (target) {
                const bounds = element.getBoundingClientRect();
                const rect = target.getBoundingClientRect();
                if (rect.top < bounds.top || rect.bottom > bounds.bottom) element.scrollTop += rect.top - bounds.top;
                return;
            }
            const index = rows.findIndex(row => {
                if (slice) return row.key === `step:${messageId}:${slice}`;
                if (row.messageId !== messageId) return false;
                if (!reasoning) return true;
                const parts = row.entry.turn.assistantMessages.find(message => message.info.id === messageId)!.parts;
                const start = row.slice?.from ? parts.findIndex(part => part.id === row.slice?.from?.partId) : 0;
                const end = row.slice?.to ? parts.findIndex(part => part.id === row.slice?.to?.partId) : parts.length;
                return parts.slice(start, end).some(part => part.type === 'reasoning');
            });
            if (index >= 0) virtualizer.scrollToIndex(index, { align: 'start' });
        };
        element.addEventListener(REVEAL_ACTIVITY_ROW, reveal);
        return () => element.removeEventListener(REVEAL_ACTIVITY_ROW, reveal);
    }, [element, groupKey, rows, virtualizer]);
}
