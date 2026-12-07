import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { DisclosureChevron } from '@/components/ui/disclosure-chevron';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { getToolIcon } from '../message/parts/toolPresentation';
import { toolDisplayName } from '../message/parts/toolRow/toolDescriptions';
import { dispatchRowExpand } from '../lib/scroll/timelineScrollIntent';
import { animateActivityDisclosure } from '@/lib/motion/activityDisclosure';
import { DiffCount } from '@/components/ui/diff-count';
import { summarizeLiveActivity } from '../lib/turns/liveActivitySummary';
import type { TimelineRow } from '../lib/turns/timelineRows';
import { normalizeToolName } from '@/lib/opencode/tools';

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

export function TurnActivityHeader({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
    const { t } = useI18n();
    return <div className="chat-message-column">
        <Button variant="ghost" size="sm" aria-expanded={expanded}
            className="gap-1.5 !ps-px text-[var(--tools-title)]"
            onClick={event => animateActivityDisclosure(event.currentTarget, onToggle)}>
            <Icon name="stack" className="size-3.5" />
            {t('chat.liveActivity.title')}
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
            className="max-w-full justify-start gap-1.5 !ps-px text-[var(--tools-description)]"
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
