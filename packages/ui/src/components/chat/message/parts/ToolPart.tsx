import React from 'react';
import { codeModeCallParts } from '@/lib/opencode/code-mode-parts';
import { readBackgroundShellID } from '@/lib/opencode/background-shell';
import { areRenderRelevantPartsEqual } from '../renderCompare';
import { useI18n } from '@/lib/i18n';
import { isShellTool, isSubagentTool, normalizeToolName } from '@/lib/opencode/tools';
import type { ToolPartProps } from './toolRow/types';
import { toolRowLabel } from '../../components/activityToolLabels';
import { ToolPartContent } from './toolRow/ToolPartContent';
import { ToolPartErrorBoundary } from './toolRow/ToolPartErrorBoundary';
import { BackgroundShellToolPartContent } from './toolRow/BackgroundShellToolPartContent';
import { ShellToolPartContent } from './toolRow/ShellToolPartContent';
import { SubagentToolPartContent } from './toolRow/SubagentToolPartContent';
import { useShownToolPart } from './toolRow/useShownToolPart';

const CodeModeCalls = ({ calls, ...options }: Pick<ToolPartProps, 'isMobile' | 'onShowPopup' | 'alwaysShowActions' | 'animateTailText'> & {
    calls: readonly ToolPartProps['part'][];
}) => {
    const [expandedCalls, setExpandedCalls] = React.useState<ReadonlySet<string>>(() => new Set());
    const toggleCall = React.useCallback((id: string) => setExpandedCalls(current => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
    }), []);
    return calls.map(call => (
        <ToolPart key={call.id} {...options} part={call} isExpanded={expandedCalls.has(call.id)} onToggle={toggleCall} />
    ));
};

const ToolPart: React.FC<ToolPartProps> = (incoming) => {
    const { t } = useI18n();
    const calls = React.useMemo(() => incoming.childCalls ?? codeModeCallParts(incoming.part), [incoming.childCalls, incoming.part]);
    const part = useShownToolPart(incoming.part, calls.length > 0);
    const props = part === incoming.part ? incoming : { ...incoming, part };
    const toolName = normalizeToolName(props.part.tool) || 'tool';
    const displayName = toolRowLabel(part, t);
    const backgroundShellID = isShellTool(toolName) ? readBackgroundShellID(props.part) : undefined;

    const content = backgroundShellID
        ? <BackgroundShellToolPartContent {...props} shellID={backgroundShellID} />
        : isSubagentTool(toolName) ? <SubagentToolPartContent {...props} />
            : isShellTool(toolName) ? <ShellToolPartContent {...props} />
                : <ToolPartContent {...props} childCalls={calls}>
                    {props.isExpanded && calls.length > 0 && (
                        <CodeModeCalls calls={calls} isMobile={props.isMobile} onShowPopup={props.onShowPopup}
                            alwaysShowActions={props.alwaysShowActions} animateTailText={props.animateTailText} />
                    )}
                </ToolPartContent>;
    return (
        <ToolPartErrorBoundary
            displayName={displayName}
            errorLabel={t('chat.toolPart.error')}
            resetKey={props.part}
            toolName={toolName}
        >
            {content}
        </ToolPartErrorBoundary>
    );
};

export default React.memo(ToolPart, (prev, next) => {
    return areRenderRelevantPartsEqual([prev.part], [next.part])
        && prev.childCalls === next.childCalls
        && prev.isExpanded === next.isExpanded
        && prev.isMobile === next.isMobile
        && prev.alwaysShowActions === next.alwaysShowActions
        && prev.onShowPopup === next.onShowPopup
        && prev.animateTailText === next.animateTailText
        && prev.failureReason === next.failureReason;
});
