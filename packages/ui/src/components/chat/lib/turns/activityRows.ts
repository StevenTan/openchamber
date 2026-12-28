import { createContext } from 'react';
import { z } from 'zod';

import type { Part, ToolPart } from '@/lib/opencode/model';
import { isExecuteTool, isQuestionTool, isShownInPlace } from '@/lib/opencode/tools';
import { isSessionNoticePart } from '@/lib/opencode/session-notices';
import { filterVisibleParts, isEmptyTextPart } from '../../message/partUtils';
import { isStandaloneTool } from '../../message/parts/toolRenderUtils';

const codeModeParentID = z.string().optional().catch(undefined);

const isToolRunning = (status: string | undefined): boolean => (
    status === 'pending' || status === 'running' || status === 'started'
);

export const isToolRowShown = (toolPart: ToolPart): boolean => {
    const { state } = toolPart;
    if (isToolRunning(state.status)) return true;
    if (state.status !== 'completed' && state.status !== 'error') return false;
    return state.time.end >= state.time.start;
};

export const activityName = (part: Part): string | undefined => {
    if (part.type === 'reasoning') return 'reasoning';
    if (part.type !== 'tool' || !isToolRowShown(part) || isStandaloneTool(part.tool) || isQuestionTool(part.tool)
        || isSessionNoticePart(part) || isShownInPlace(part.tool, part.state)) return undefined;
    return part.tool;
};

export const codeModeParent = (part: Part): string | undefined => {
    if (part.type !== 'tool' || !('metadata' in part.state)) return;
    return codeModeParentID.parse(part.state.metadata?.codeModeParent);
};

export const groupCodeModeCalls = (parts: readonly Part[]) => {
    const parents = new Map<string, ToolPart>();
    const calls = new Map<Part, ToolPart[]>();
    const nested = new Set<Part>();
    for (const part of parts) {
        if (part.type === 'tool' && isExecuteTool(part.tool) && activityName(part)) parents.set(part.callID, part);
    }
    if (parents.size) {
        for (const part of parts) {
            const id = codeModeParent(part);
            const parent = id && parents.get(id);
            if (!parent || part.type !== 'tool' || isExecuteTool(part.tool) || !activityName(part)) continue;
            const children = calls.get(parent);
            if (children) children.push(part);
            else calls.set(parent, [part]);
            nested.add(part);
        }
    }
    return { calls, nested };
};

export const isActivityRowPart = (part: Part): boolean => {
    if (part.type === 'tool') return isToolRowShown(part);
    if (part.type === 'text') return !isEmptyTextPart(part);
    return part.type === 'reasoning';
};

export const activityRowParts = (parts: Part[], showReasoning: boolean): Part[] => (
    filterVisibleParts(parts, { includeReasoning: showReasoning }).filter(isActivityRowPart)
);

interface ActivityTrim {
    readonly hiddenMessages: number;
    readonly skipRows: number;
    readonly hiddenRows: number;
}

const NO_TRIM: ActivityTrim = { hiddenMessages: 0, skipRows: 0, hiddenRows: 0 };

export const planActivityTrim = (rowsPerMessage: readonly number[], visibleRows: number): ActivityTrim => {
    let kept = 0;
    for (let index = rowsPerMessage.length - 1; index >= 0; index -= 1) {
        const rows = rowsPerMessage[index] ?? 0;
        if (kept + rows <= visibleRows) {
            kept += rows;
            continue;
        }
        let hiddenRows = 0;
        for (let earlier = 0; earlier <= index; earlier += 1) hiddenRows += rowsPerMessage[earlier] ?? 0;
        const skipRows = rows - (visibleRows - kept);
        if (skipRows >= rows) return { hiddenMessages: index + 1, skipRows: 0, hiddenRows };
        return { hiddenMessages: index, skipRows, hiddenRows: hiddenRows - (rows - skipRows) };
    }
    return NO_TRIM;
};

export const ActivityRowSkipContext = createContext<{ messageId: string; rows: number } | null>(null);
