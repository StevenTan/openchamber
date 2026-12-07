import React from 'react';

import TurnItem from '../components/TurnItem';
import { ActivityGroup, TurnActivityHeader } from '../components/LiveTurnActivity';
import { MessageSliceContext } from '../message/messageSliceContext';
import { cn } from '@/lib/utils';
import type { RenderRow, ToggleTurnActivity, TurnEntry } from './types';
import { useTurnMessageRenderer, type TurnRendererInput } from './useTurnMessageRenderer';

type TurnRowProps = Omit<TurnRendererInput, 'turn' | 'isLastTurn' | 'nextEntryFirstMessage'> & {
    row: Exclude<RenderRow, { kind: 'ungrouped' }>;
    entry: TurnEntry;
    onToggleTurnActivity: ToggleTurnActivity;
};

export const TurnRow = React.memo(({
    row,
    entry,
    onToggleTurnActivity,
    ...rendererInput
}: TurnRowProps) => {
    const { turn } = entry;
    const renderMessage = useTurnMessageRenderer({
        ...rendererInput,
        turn,
        isLastTurn: entry.isLastTurn,
        nextEntryFirstMessage: entry.nextEntryFirstMessage,
    });
    if (row.kind === 'turn-head') {
        return <TurnItem turn={turn} gapBelow={row.gapBelow} renderMessage={renderMessage} />;
    }

    let content: React.ReactNode = null;
    if (row.kind === 'turn-activity') {
        content = <TurnActivityHeader turn={turn} working={entry.isLastTurn && rendererInput.sessionIsWorking}
            expanded={row.expanded} onToggle={() => onToggleTurnActivity(row.key, !row.expanded)} />;
    } else if (row.kind === 'turn-fold') {
        content = <ActivityGroup row={row} onToggle={onToggleTurnActivity} />;
    } else if (row.kind === 'turn-message') {
        const message = turn.assistantMessages.find(candidate => candidate.info.id === row.messageId);
        if (message) content = <MessageSliceContext.Provider value={row.slice}>{renderMessage(message)}</MessageSliceContext.Provider>;
    }
    return (
        <div className={cn('relative w-full', row.kind === 'turn-message' && row.activityDetail && '[&_.chat-message-column]:border-s [&_.chat-message-column]:border-border [&_.chat-message-column]:ps-3', row.gapBelow && 'pb-2')} data-turn-row={turn.turnId} data-timeline-row-key={row.key}>
            {content}
        </div>
    );
});

TurnRow.displayName = 'TurnRow';
