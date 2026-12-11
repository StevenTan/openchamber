import React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { TimelineMessageRow } from '../lib/turns/timelineRows';
import { estimateTimelineRowSize } from '../lib/turns/rowSizeEstimate';
import { readColumnWidth, readToolLineHeight } from './timelineMetrics';
import { useUIStore } from '@/stores/useUIStore';
import { useActivityGroupNavigation } from '@/hooks/useActivityGroupNavigation';

export function ActivityGroupContent({ groupKey, rows, renderRow }: {
    groupKey: string;
    rows: TimelineMessageRow[];
    renderRow: (row: TimelineMessageRow) => React.ReactNode;
}) {
    const showReasoningTraces = useUIStore(state => state.showReasoningTraces);
    const collapsibleThinkingBlocks = useUIStore(state => state.collapsibleThinkingBlocks);
    const [element, setElement] = React.useState<HTMLDivElement | null>(null);
    const virtualizer = useVirtualizer({
        count: rows.length,
        getScrollElement: () => element,
        enabled: element !== null,
        getItemKey: index => rows[index].key,
        estimateSize: index => estimateTimelineRowSize(rows[index], {
            columnWidth: readColumnWidth(element), lineHeight: readToolLineHeight(),
            showReasoningTraces, collapsibleThinkingBlocks, viewportHeight: window.innerHeight,
        }) ?? 320,
        overscan: 1,
    });

    useActivityGroupNavigation(element, groupKey, rows, virtualizer);

    return <div ref={setElement} id={`${groupKey}:content`} role="region" aria-labelledby={`${groupKey}:header`}
        tabIndex={0} data-activity-scroll={groupKey}
        style={{ maxHeight: 'min(720px, 75dvh)', overflowY: 'auto' }}>
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
            {virtualizer.getVirtualItems().map(item => <div key={item.key} data-index={item.index}
                ref={virtualizer.measureElement} data-timeline-row-key={rows[item.index].key}
                className="[&_.chat-message-column]:border-s [&_.chat-message-column]:border-border [&_.chat-message-column]:ps-8"
                style={{ position: 'absolute', top: 0, insetInlineStart: 0, width: '100%', transform: `translateY(${item.start}px)` }}>
                {renderRow(rows[item.index])}
            </div>)}
        </div>
    </div>;
}
