import React from 'react';

import type { RenderRow } from './types';

export const useTimelineRowIndexes = (rows: RenderRow[]) => React.useMemo(() => {
    const messageIndexes = new Map<string, number>();
    const visibleMessages = new Set<string>();
    const pageIndexes = new Map<string, number>();
    const turnIndexes = new Map<string, number>();
    const rowIndexes = new Map<string, number>();
    const hiddenGroups = new Map<string, string[]>();
    const reasoningGroups = new Map<string, string[]>();
    let latestActivity: Extract<RenderRow, { kind: 'turn-activity' }> | undefined;
    for (const [index, row] of rows.entries()) {
        rowIndexes.set(row.key, index);
        if (row.kind === 'ungrouped') {
            messageIndexes.set(row.entry.message.info.id, index);
        } else if (row.kind === 'turn-head') {
            turnIndexes.set(row.entry.turn.turnId, index);
            messageIndexes.set(row.entry.turn.userMessage.info.id, index);
        } else if (row.kind === 'turn-activity' || row.kind === 'turn-fold') {
            if (row.kind === 'turn-activity') latestActivity = row;
            const parent = row.kind === 'turn-activity' ? [row.key] : [];
            for (const child of row.kind === 'turn-activity' ? row.hidden : [row]) {
                if (child.kind === 'turn-message') {
                    if (!messageIndexes.has(child.messageId)) messageIndexes.set(child.messageId, index);
                    hiddenGroups.set(child.messageId, parent);
                    hiddenGroups.set(child.key, parent);
                }
                if (child.kind !== 'turn-fold') continue;
                const groups = [...parent, child.key];
                for (const detail of child.children) rowIndexes.set(detail.key, index);
                for (const [id, message] of child.messages) {
                    if (!messageIndexes.has(id)) messageIndexes.set(id, index);
                    if (!hiddenGroups.has(id)) hiddenGroups.set(id, groups);
                    if (message.parts.some(part => part.type === 'reasoning')) reasoningGroups.set(id, groups);
                    for (const part of message.parts) hiddenGroups.set(`step:${id}:${part.id}:0`, groups);
                }
            }
        } else if (row.kind === 'turn-message') {
            if (!visibleMessages.has(row.messageId)) messageIndexes.set(row.messageId, index);
            visibleMessages.add(row.messageId);
            for (const id of row.pageIds) pageIndexes.set(`${row.messageId}:${id}`, index);
        }
    }
    for (const id of visibleMessages) hiddenGroups.delete(id);
    return { pageIndexes, messageIndexMap: messageIndexes, turnIndexMap: turnIndexes, rowIndexByKey: rowIndexes, hiddenGroups, reasoningGroups, latestActivity };
}, [rows]);
