import { isInvisibleText } from '@/lib/invisibleText';
import { isHiddenUserMessage } from '../../message/hiddenUserMessage';
import { filterVisibleParts, isEmptyTextPart } from '../../message/partUtils';
import { answerChunkCuts } from './answerChunks';
import { isQuestionTool, isShownInPlace } from '@/lib/opencode/tools';
import { isSessionNoticePart } from '@/lib/opencode/session-notices';
import { isStandaloneTool } from '../../message/parts/toolRenderUtils';
import { isToolRowShown } from './activityRows';
import type { TimelineEntry } from './timelineEntries';
import type { ChatMessageEntry } from './types';
import { activityToolKinds } from './activityToolSummary';

type TurnEntry = Extract<TimelineEntry, { kind: 'turn' }>;
type UngroupedEntry = Extract<TimelineEntry, { kind: 'ungrouped' }>;

export type TextCut = { partId: string; offset: number };

export type MessageSlice = {
    from?: TextCut;
    to?: TextCut;
    index: number;
    count: number;
    onlyMessageEnd?: boolean;
};

export type TimelineMessageRow = {
    kind: 'turn-message';
    key: string;
    messageId: string;
    slice: MessageSlice | null;
    pageIds: string[];
    compaction?: ChatMessageEntry;
    activityDetail?: boolean;
    prose?: boolean;
} & TurnRowFields;

export type TimelineRow =
    | { kind: 'ungrouped'; key: string; entry: UngroupedEntry }
    | ({ kind: 'turn-head'; key: string } & TurnRowFields)
    | ({ kind: 'turn-activity'; key: string; expanded: boolean; hidden: TimelineRow[] } & TurnRowFields)
    | ({ kind: 'turn-fold'; key: string; tools: Map<string, number>; messages: Map<string, ChatMessageEntry>; expanded: boolean; children: TimelineMessageRow[] } & TurnRowFields)
    | TimelineMessageRow;

type TurnRowFields = {
    entry: TurnEntry;
    gapBelow: boolean;
};

export type TimelineRowsOptions = {
    collapsedActivity: boolean;
    expandedTurns: ReadonlyMap<string, boolean>;
    showReasoningTraces: boolean;
};

const isMessageCompleted = (message: ChatMessageEntry): boolean => (
    message.info.role === 'assistant' && (message.info.time.completed ?? 0) > 0
);

const PARTS_PER_ROW = 24;

type Part = ChatMessageEntry['parts'][number];

const activityName = (part: Part): string | undefined => {
    if (part.type === 'reasoning') return 'reasoning';
    if (part.type !== 'tool' || !isToolRowShown(part) || isStandaloneTool(part.tool) || isQuestionTool(part.tool)
        || isSessionNoticePart(part) || isShownInPlace(part.tool, part.state)) return undefined;
    return part.tool;
};

const timelineParts = (message: ChatMessageEntry, showReasoning: boolean) =>
    filterVisibleParts(message.parts, { includeReasoning: showReasoning }).filter(part =>
        !(part.type === 'reasoning' && (part.time?.end !== undefined || isMessageCompleted(message)) && isInvisibleText(part.text)) && !isEmptyTextPart(part) && (part.type === 'text' || part.type === 'reasoning' || part.type === 'tool' || part.type === 'file'));

export const livePartLayout = (messages: ChatMessageEntry[], showReasoning: boolean): string =>
    JSON.stringify(messages.map(message => [message.info.id, ...timelineParts(message, showReasoning).map(part => [part.id, activityName(part), part.type === 'tool' ? part.state.status : undefined])]));

const turnRows = (entry: TurnEntry, options: TimelineRowsOptions): TimelineRow[] => {
    const { turn } = entry;
    const fields = { entry, gapBelow: false };
    let rows: TimelineRow[] = [{ kind: 'turn-head', key: entry.key, ...fields }];
    let group: Extract<TimelineRow, { kind: 'turn-fold' }> | undefined;
    for (const { message, role } of turn.messages) {
        const messageId = message.info.id;
        if (role === 'compaction' && messageId !== turn.turnId && !turn.waitingNotices?.includes(message)) {
            group = undefined;
            rows.push({ kind: 'turn-message', key: `step:${messageId}`, ...fields, messageId, compaction: message, slice: null, pageIds: [] });
            continue;
        }
        if (role !== 'assistant') continue;
        const completed = isMessageCompleted(message);
        const parts = timelineParts(message, options.showReasoningTraces);
        const segments: { from?: TextCut; group?: typeof group; header?: boolean; pageIds: string[]; prose: boolean }[] = [];
        let partsInRow = 0;
        for (const part of parts) {
            const name = options.collapsedActivity ? activityName(part) : undefined;
            const beginGroup = name && !group;
            if (name) {
                if (!group) {
                    const key = `fold:${messageId}:${part.id}`;
                    group = { kind: 'turn-fold', key, ...fields, tools: new Map(), messages: new Map(), children: [],
                        expanded: options.expandedTurns.get(key) ?? false };
                }
                for (const kind of activityToolKinds(part)) group.tools.set(kind, (group.tools.get(kind) ?? 0) + 1);
                let grouped = group.messages.get(messageId);
                if (!grouped) {
                    grouped = { info: message.info, parts: [] };
                    group.messages.set(messageId, grouped);
                }
                grouped.parts.push(part);
            } else {
                group = undefined;
            }
            const previous = segments.at(-1);
            if (!previous || previous.group !== group || partsInRow === PARTS_PER_ROW
                || (options.collapsedActivity && previous.prose !== (part.type === 'text'))) {
                segments.push({ from: segments.length ? { partId: part.id, offset: 0 } : undefined, group, header: Boolean(beginGroup), pageIds: [], prose: true });
                partsInRow = 0;
            }
            if (part.type !== 'text') segments[segments.length - 1].prose = false;
            if (part.type === 'text' || (part.type === 'tool' && isShownInPlace(part.tool, part.state))) segments[segments.length - 1].pageIds.push(part.id);
            partsInRow++;
            if (part.type === 'text' && completed && part.time?.end !== undefined) {
                for (const offset of answerChunkCuts(part.text)) {
                    segments.push({ from: { partId: part.id, offset }, pageIds: [], prose: true });
                    partsInRow = 1;
                }
            }
        }
        if (!parts.length) segments.push({ pageIds: [], prose: false });
        segments.forEach((segment, index) => {
            if (segment.group) {
                if (segment.header) rows.push(segment.group);
                if (!segment.group.expanded) {
                    if (index === segments.length - 1 && message.info.role === 'assistant' && message.info.error) {
                        rows.push({ kind: 'turn-message', key: `end:${messageId}`, ...fields, messageId, pageIds: [],
                            slice: { index, count: segments.length, onlyMessageEnd: true } });
                    }
                    return;
                }
            }
            const from = segment.from;
            const to = segments[index + 1]?.from;
            const target = segment.group ? segment.group.children : rows;
            target.push({ kind: 'turn-message', key: from ? `step:${messageId}:${from.partId}:${from.offset}` : `step:${messageId}`,
                ...fields, messageId, pageIds: segment.pageIds, activityDetail: Boolean(segment.group), prose: segment.prose, slice: segments.length === 1 ? null : { from, to, index, count: segments.length } });
        });
    }

    let lastGroup = -1;
    let replyMessageId: string | undefined;
    for (let index = rows.length - 1; index > 0; index--) {
        const row = rows[index];
        if (row.kind === 'turn-fold') {
            lastGroup = index;
            break;
        }
        if (row.kind === 'turn-message' && row.prose) replyMessageId ??= row.messageId;
    }
    if (lastGroup >= 0) {
        const key = `activity:${turn.turnId}`;
        const expanded = options.expandedTurns.get(key) ?? true;
        const hidden: TimelineRow[] = [];
        if (!expanded) {
            rows = rows.filter((row, index) => {
                const hide = row.kind === 'turn-fold' || (row.kind === 'turn-message'
                    && (row.activityDetail || (row.compaction?.info.role === 'compaction' && row.compaction.info.status === 'completed')
                        || (row.prose && (index < lastGroup || row.messageId !== replyMessageId))));
                if (hide) hidden.push(row);
                return !hide;
            });
        }
        rows.splice(1, 0, { ...fields, kind: 'turn-activity', key, expanded, hidden });
    }
    const last = rows[rows.length - 1];
    if (last.kind !== 'ungrouped' && !isHiddenUserMessage(entry.nextEntryFirstMessage)) rows[rows.length - 1] = { ...last, gapBelow: true };
    return rows;
};

const isSameSlice = (previous: MessageSlice | null, next: MessageSlice | null): boolean => (
    previous?.from?.partId === next?.from?.partId && previous?.from?.offset === next?.from?.offset
    && previous?.to?.partId === next?.to?.partId && previous?.to?.offset === next?.to?.offset
    && previous?.count === next?.count
);

const isSameRow = (previous: TimelineRow, next: TimelineRow): boolean => {
    if (previous.kind !== next.kind || previous.entry !== next.entry) return false;
    if (previous.kind === 'ungrouped' || next.kind === 'ungrouped') return true;
    if (previous.gapBelow !== next.gapBelow) return false;
    if (previous.kind === 'turn-message' && next.kind === 'turn-message') {
        return previous.messageId === next.messageId && previous.activityDetail === next.activityDetail && isSameSlice(previous.slice, next.slice);
    }
    if (previous.kind === 'turn-activity' && next.kind === 'turn-activity') return previous.expanded && next.expanded;
    if (previous.kind === 'turn-fold' && next.kind === 'turn-fold') return previous.expanded === next.expanded
        && previous.tools.get('reasoning') === next.tools.get('reasoning')
        && previous.children.length === next.children.length
        && previous.children.every((child, index) => child.key === next.children[index].key && isSameRow(child, next.children[index]));
    return true;
};

export const buildTimelineRows = (
    entries: readonly TimelineEntry[],
    options: TimelineRowsOptions,
    previous: TimelineRow[],
): TimelineRow[] => {
    const previousByKey = new Map<string, TimelineRow>();
    for (const row of previous) previousByKey.set(row.key, row);
    const rows: TimelineRow[] = [];
    for (const entry of entries) {
        const built: TimelineRow[] = entry.kind === 'turn' ? turnRows(entry, options) : [{ kind: 'ungrouped', key: entry.key, entry }];
        for (const row of built) {
            const reusable = previousByKey.get(row.key);
            rows.push(reusable && isSameRow(reusable, row) ? reusable : row);
        }
    }
    const unchanged = rows.length === previous.length && rows.every((row, index) => row === previous[index]);
    return unchanged ? previous : rows;
};
