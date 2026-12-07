import React from 'react';
import { DisclosureChevron } from '@/components/ui/disclosure-chevron';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { getToolIcon } from '../message/parts/toolPresentation';
import { getToolDescription, toolDisplayName } from '../message/parts/toolRow/toolDescriptions';
import { dispatchRowExpand } from '../lib/scroll/timelineScrollIntent';
import { animateActivityDisclosure } from '@/lib/motion/activityDisclosure';
import { DiffCount } from '@/components/ui/diff-count';
import { summarizeLiveActivity } from '../lib/turns/liveActivitySummary';
import type { TimelineRow } from '../lib/turns/timelineRows';
import { normalizeToolName } from '@/lib/opencode/tools';
import { formatSessionActivityDuration } from '@/components/session/sessionActivityDurationFormat';
import { useDurationTickerNow } from '@/hooks/useDurationTicker';
import { formatAgentStatus } from '@/lib/agentStatus';
import { isInvisibleText } from '@/lib/invisibleText';
import type { Part } from '@/lib/opencode/model';
import type { ChatMessageEntry, TurnRecord } from '../lib/turns/types';
import { useChatTranscriptDirectory } from '../chatColumnSession';
import { optionalText } from '@/lib/opencode/toolInputSchemas';

const activityLabels = {
    reasoning: 'chat.reasoningTrace.thinking',
    read: 'chat.permissionCard.summary.read',
    edit: 'chat.permissionCard.summary.edit',
    patch: 'chat.permissionCard.summary.edit',
    shell: 'chat.permissionCard.summary.shell',
    openchamber_commands_exec_command: 'chat.permissionCard.summary.shell',
    glob: 'chat.permissionCard.summary.glob',
    grep: 'chat.permissionCard.summary.grep',
    webfetch: 'chat.permissionCard.summary.webfetch',
    websearch: 'chat.permissionCard.summary.websearch',
    skill: 'chat.permissionCard.summary.skill',
} as const;

const hasActivityLabel = (name: string): name is keyof typeof activityLabels => Object.hasOwn(activityLabels, name);

function runningActivity(last: ChatMessageEntry | undefined, directory: string, t: ReturnType<typeof useI18n>['t'], locale: ReturnType<typeof useI18n>['locale']) {
    const parts = last?.info.role === 'assistant' && !last.info.time.completed ? last.parts : [];
    let lastPart: Part | undefined;
    for (let index = parts.length - 1; index >= 0; index--) {
        const part = parts[index];
        if (part.type === 'tool' && (part.state.status === 'running' || part.state.status === 'pending')) {
            const name = normalizeToolName(part.tool);
            const description = getToolDescription(part, part.state, directory, t);
            if (name === 'shell' || name === 'openchamber_commands_exec_command') {
                const detail = optionalText.parse(part.state.input.description) ?? description;
                return {
                    label: detail ? t('chat.liveActivity.runningCommand') : formatAgentStatus(t, locale, { key: 'chat.agentStatus.command' }),
                    detail,
                };
            }
            return {
                label: hasActivityLabel(name) ? t(activityLabels[name]) : toolDisplayName(part.tool, t),
                detail: description,
            };
        }
        if (!lastPart && (part.type === 'tool' || part.type === 'reasoning' || (part.type === 'text' && !isInvisibleText(part.text)))) lastPart = part;
    }
    const key = lastPart?.type === 'reasoning' && lastPart.time.end === undefined ? 'chat.agentStatus.thinking'
        : lastPart?.type === 'text' && lastPart.time?.end === undefined ? 'chat.agentStatus.composing'
            : 'chat.agentStatus.working';
    return { label: formatAgentStatus(t, locale, { key }), detail: '' };
}

export function TurnActivityHeader({ turn, working, expanded, onToggle }: {
    turn: TurnRecord;
    working: boolean;
    expanded: boolean;
    onToggle: () => void;
}) {
    const { t, locale } = useI18n();
    const directory = useChatTranscriptDirectory() ?? '';
    const last = turn.assistantMessages.at(-1);
    const activity = React.useMemo(() => working ? runningActivity(last, directory, t, locale) : null, [working, last, directory, t, locale]);
    const now = useDurationTickerNow(working && turn.startedAt !== undefined);
    const elapsed = working
        ? (turn.startedAt === undefined ? undefined : now - turn.startedAt)
        : (!turn.stream.isStreaming ? turn.durationMs : undefined);
    const duration = elapsed === undefined ? '' : formatSessionActivityDuration(elapsed, t);
    const label = activity?.label ?? (duration ? t('chat.liveActivity.worked', { duration }) : t('chat.liveActivity.title'));
    return <div className="chat-message-column">
        <Button variant="ghost" size="sm" data-turn-activity="" aria-expanded={expanded}
            className="-mx-2 w-[calc(100%+var(--spacing-4))] min-w-0 justify-start gap-1.5 !ps-[calc(var(--spacing-2)+1px)] !pe-4 text-start font-normal text-[var(--tools-description)] focus-visible:bg-interactive-hover"
            onClick={event => animateActivityDisclosure(event.currentTarget, onToggle)}>
            <span className="min-w-0 truncate" title={activity?.detail ? `${label} ${activity.detail}` : undefined}>
                {label}
                {activity?.detail && <> <bdi className="text-[var(--tools-title)]">{activity.detail}</bdi></>}
            </span>
            {working && duration && <span className="shrink-0 tabular-nums">{duration}</span>}
            <DisclosureChevron expanded={expanded} className="size-3 shrink-0" />
        </Button>
    </div>;
}

export function ActivityGroup({ row, onToggle }: {
    row: Extract<TimelineRow, { kind: 'turn-fold' }>;
    onToggle: (id: string, expanded: boolean) => void;
}) {
    const { t } = useI18n();
    const summary = React.useMemo(() => summarizeLiveActivity([...row.messages.values()]), [row.messages]);
    const names = [...row.tools].map(([name, count]) => {
        const tool = normalizeToolName(name);
        const label = hasActivityLabel(tool) ? t(activityLabels[tool]) : toolDisplayName(name, t);
        return count === 1 ? label : `${label} ×${count}`;
    });
    return <div className="chat-message-column">
        <Button variant="ghost" size="sm" data-activity-group="" aria-expanded={row.expanded}
            className="-mx-2 w-[calc(100%+var(--spacing-4))] min-w-0 justify-start gap-1.5 !ps-[calc(var(--spacing-2)+1px)] !pe-4 text-[var(--tools-description)] focus-visible:bg-interactive-hover"
            onClick={event => {
                if (!row.expanded) dispatchRowExpand(event.currentTarget);
                animateActivityDisclosure(event.currentTarget, () => onToggle(row.key, !row.expanded));
            }}>
            {getToolIcon(row.tools.keys().next().value ?? 'reasoning')}
            <span className="truncate">{names.join(' · ')}</span>
            {summary.files > 0 && <span>{t(summary.files === 1 ? 'chat.liveActivity.changedFile' : 'chat.liveActivity.changedFiles', { count: summary.files })}</span>}
            {summary.hasCompleteDiff && (summary.additions > 0 || summary.deletions > 0) && <DiffCount added={summary.additions} removed={summary.deletions} />}
            <DisclosureChevron expanded={row.expanded} className="size-3 shrink-0" />
        </Button>
    </div>;
}
