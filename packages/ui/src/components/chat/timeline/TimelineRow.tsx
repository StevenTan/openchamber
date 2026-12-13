import React from 'react';

import { streamPerfCount } from '@/stores/utils/streamDebug';
import { TurnRow } from './TurnRow';
import { TurnFileChangesCard } from '../message/body/TurnFileChangesCard';
import { UngroupedMessageRow } from './UngroupedMessageRow';
import type { RenderRow } from './types';
import { TimelineRowContext } from './timelineRowContext';

const subscribeNowhere = () => () => {};
const readNothing = () => null;

export const TimelineRow = React.memo(({ row }: { row: RenderRow }) => {
    const context = React.useContext(TimelineRowContext);
    const live = context?.streamingTailKey === row.entry.key;
    const liveTail = context?.liveTail;
    const liveEntry = React.useSyncExternalStore(
        live && liveTail ? liveTail.subscribe : subscribeNowhere,
        live && liveTail ? () => {
            const entry = liveTail.get();
            return entry?.key === row.entry.key ? entry : null;
        } : readNothing,
    );
    if (!context) return null;

    const entry = liveEntry ?? row.entry;
    const activeStreamingMessageId = live ? context.activeStreamingMessageId : null;
    const activeStreamingPhase = live ? context.activeStreamingPhase : null;
    if (row.kind === 'ungrouped' || entry.kind === 'ungrouped') {
        if (entry.kind !== 'ungrouped') return null;
        return (
            <UngroupedMessageRow
                message={entry.message}
                nextMessage={entry.nextMessage}
                isFirstRow={entry.isFirstRow}
                scrollToBottom={context.scrollToBottom}
                shouldAnimateUserMessage={context.shouldAnimateUserMessage}
                onUserAnimationConsumed={context.onUserAnimationConsumed}
                activeStreamingMessageId={activeStreamingMessageId}
                activeStreamingPhase={activeStreamingPhase}
                reviewTransferDirection={context.reviewTransferDirection}
            />
        );
    }
    streamPerfCount('ui.message_list_entry.render');
    if (row.kind === 'turn-files') {
        const { turn, isLastTurn } = entry;
        return (
            <div className="chat-message-column" data-turn-row={turn.turnId} data-timeline-row-key={row.key}>
                <TurnFileChangesCard key={turn.turnId} files={turn.changedFiles} fileDiffs={turn.fileDiffs}
                    turnId={turn.turnId} isLatestTurn={isLastTurn} isWorking={isLastTurn && context.sessionIsWorking} />
            </div>
        );
    }
    return (
        <TurnRow
            row={row}
            entry={entry}
            scrollToBottom={context.scrollToBottom}
            sessionIsWorking={live && context.sessionIsWorking}
            onToggleTurnActivity={context.onToggleTurnActivity}
            shouldAnimateUserMessage={context.shouldAnimateUserMessage}
            onUserAnimationConsumed={context.onUserAnimationConsumed}
            activeStreamingMessageId={activeStreamingMessageId}
            activeStreamingPhase={activeStreamingPhase}
            reviewTransferDirection={context.reviewTransferDirection}
        />
    );
});

TimelineRow.displayName = 'TimelineRow';
