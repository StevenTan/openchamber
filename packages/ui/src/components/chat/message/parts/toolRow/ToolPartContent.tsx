import React from 'react';
import { DisclosureChevron } from '@/components/ui/disclosure-chevron';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { cn } from '@/lib/utils';
import { BlockBody } from '../BlockLine';
import type { ToolPart as ToolPartType } from '@/lib/opencode/model';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useUIStore } from '@/stores/useUIStore';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { Icon } from '@/components/icon/Icon';
import { MinDurationShineText } from '../MinDurationShineText';
import { getToolIcon } from '../toolPresentation';
import { guestToolHeaderReadsOutput, renderGuestToolHeader, useGuestToolPresentation } from '@/lib/guests/tool-presentation';
import { HoverTooltip } from '@/components/ui/row-tooltip';
import { useI18n } from '@/lib/i18n';
import { useChatTranscriptDirectory } from '@/components/chat/chatColumnSession';
import { dispatchRowExpand } from '@/components/chat/lib/scroll/timelineScrollIntent';
import { isEditTool, isExecuteTool, isPatchTool, isShellTool, isSubagentTool, subagentAgent, isWriteTool, normalizeToolName, executeNamespace, executeSummary, temporaryDataDetail } from '@/lib/opencode/tools';
import { ApplyPatchFileButtons } from '../ApplyPatchFileButtons';
import { QuietAction } from '../ToolResultParts';
import { useToolContentCompletion } from '../useToolContentCompletion';
import { DiffCount } from '@/components/ui/diff-count';
import type { ToolStateWithMetadata, ToolPartProps, ToolRowHeader } from './types';
import { TOOL_ROW_TITLE_CLASS, TOOL_ROW_DESCRIPTION_CLASS, TOOL_ERROR_ICON_STYLE, TOOL_NORMAL_ICON_STYLE, TOOL_ERROR_TITLE_STYLE, TOOL_NORMAL_TITLE_STYLE } from './toolRowStyles';
import { LiveDuration } from './LiveDuration';
import { parseDiffStats, parseWriteLineCount } from './toolChangeSummary';
import { getToolDescriptionPath, getToolDescription, describeOpenChamberRow, describeOpencodeRow } from './toolDescriptions';
import { toolRowLabel } from '../../../components/activityToolLabels';
import { OpenSubtaskButton } from './OpenSubtaskButton';
import { renderAnimatedPathWithIcon } from './toolPathRendering';
import { ToolExpandedContent } from './ToolExpandedContent';
import { useToolRowTiming } from './useToolRowTiming';
import { useToolRowOpenActions } from './useToolRowOpenActions';

const TOOL_ROW_LAYOUT = 'flex gap-1.5 rounded-xl py-1.5 ps-px';

export const ToolPartContent: React.FC<React.PropsWithChildren<ToolPartProps> & { header?: ToolRowHeader; subagentSessionId?: string }> = ({
    part,
    childCalls,
    children,
    isExpanded,
    onToggle: toggleRow,
    isMobile,
    onShowPopup,
    animateTailText = true,
    failureReason,
    header,
    subagentSessionId: taskSessionId,
}) => {
    const { t } = useI18n();
    const rowRef = React.useRef<HTMLDivElement>(null);
    const hasCalls = Boolean(childCalls?.length);
    const [showScript, setShowScript] = React.useState(false);
    const onToggle = (toolId: string) => {
        if (!isExpanded) dispatchRowExpand(rowRef.current, hasCalls || isShellTool(part.tool) || normalizeToolName(part.tool) === 'openchamber_commands_exec_command');
        if (showScript) setShowScript(false);
        toggleRow(toolId);
    };
    const state = part.state;
    const stateWithData = state as ToolStateWithMetadata;
    const metadata = stateWithData.metadata;
    const input = stateWithData.input;
    const showToolFileIcons = useUIStore((s) => s.showToolFileIcons);
    const currentDirectory = useEffectiveDirectory() ?? '';

    const normalizedPartTool = normalizeToolName(part.tool);
    const isTaskTool = isSubagentTool(normalizedPartTool);
    const presentation = useGuestToolPresentation(part.tool);

    const status = state?.status as string | undefined;
    const isFinalized = status === 'completed' || status === 'error' || status === 'aborted' || status === 'failed' || status === 'timeout' || status === 'cancelled';
    const isError = status === 'error' || status === 'failed';

    const { isActive, effectiveTimeStart, effectiveTimeEnd } = useToolRowTiming(part.id, stateWithData.time, isFinalized);

    const [headerActionsSlot, setHeaderActionsSlot] = React.useState<HTMLSpanElement | null>(null);

    const shouldTreatAsFinalized = isFinalized;

    const diffStats = React.useMemo(() => {
        return (isEditTool(normalizedPartTool) || isPatchTool(normalizedPartTool))
            ? parseDiffStats(metadata)
            : null;
    }, [metadata, normalizedPartTool]);
    const writeLineCount = React.useMemo(() => {
        return isWriteTool(normalizedPartTool) ? parseWriteLineCount(input) : null;
    }, [input, normalizedPartTool]);
    const isMultiFileApplyPatch = isPatchTool(normalizedPartTool) && Array.isArray(metadata?.files) && metadata.files.length > 1;
    const normalizedPart = normalizedPartTool !== part.tool ? ({ ...part, tool: normalizedPartTool } as ToolPartType) : part;
    const descriptionPath = getToolDescriptionPath(normalizedPart, state, currentDirectory);
    const stateOutput = typeof stateWithData.output === 'string' ? stateWithData.output : undefined;
    const scriptNamespace = isExecuteTool(part.tool) ? executeNamespace(metadata) : undefined;
    const plainDescription = getToolDescription(normalizedPart, state, currentDirectory, t, scriptNamespace);
    const builtInDescription = describeOpenChamberRow(normalizedPart, input, stateOutput, t)
        ?? describeOpencodeRow(part, plainDescription, t)
        ?? plainDescription;
    const guestHeader = React.useMemo(
        () => (presentation ? renderGuestToolHeader(presentation, { input, output: stateOutput, metadata }) : null),
        [input, metadata, presentation, stateOutput],
    );
    const storeDetail = temporaryDataDetail(part.tool, state);
    const description = guestHeader?.subtitle ?? storeDetail ?? builtInDescription;
    const rowTool = scriptNamespace ?? (normalizedPartTool || part.tool);
    const showScriptSummary = isExecuteTool(part.tool) && !guestHeader && Boolean(executeSummary(input));
    const displayName = guestHeader?.title ?? toolRowLabel(part, t, scriptNamespace);

    const failureDetail = isError && !isExpanded ? failureReason : undefined;

    const guestSubtitle = guestHeader?.subtitle ?? null;
    const justificationText = React.useMemo(() => {
        if (guestSubtitle || storeDetail || showScriptSummary) {
            return null;
        }
        if (isShellTool(normalizedPartTool)) {
            return null;
        }
        if (isPatchTool(normalizedPartTool)) {
            return null;
        }
        if (
            descriptionPath
            && (isPatchTool(normalizedPartTool) || isEditTool(normalizedPartTool) || isWriteTool(normalizedPartTool))
        ) {
            return null;
        }
        const inputDesc = input?.description;
        if (typeof inputDesc === 'string' && inputDesc.trim().length > 0) {
            return inputDesc;
        }
        return null;
    }, [descriptionPath, guestSubtitle, storeDetail, showScriptSummary, normalizedPartTool, input]);
    const runtime = React.useContext(RuntimeAPIContext);
    const { openApplyPatchFile, handleMainRowClick, handleMainKeyDown, quickOpenTarget, handleQuickOpen } = useToolRowOpenActions({
        part,
        normalizedPartTool,
        input,
        metadata,
        currentDirectory,
        isTaskTool,
        onToggle,
    });

    const iconStyle = isError ? TOOL_ERROR_ICON_STYLE : TOOL_NORMAL_ICON_STYLE;
    const titleStyle = isError ? TOOL_ERROR_TITLE_STYLE : TOOL_NORMAL_TITLE_STYLE;
    const storeDirectory = useChatTranscriptDirectory();
    const contentCompletion = useToolContentCompletion(
        part,
        (isExpanded && (!hasCalls || showScript)) || (presentation !== null && guestToolHeaderReadsOutput(presentation)),
        storeDirectory ?? undefined,
    );
    const panelOpen = isExpanded && (hasCalls || contentCompletion.status !== 'loading' || contentCompletion.showProgress);
    // Shell and subagent rows carry their duration: live while they run, final once settled.
    // Image generation takes tens of seconds; the ticking time shows it is still at work.
    const showsDuration = isShellTool(normalizedPartTool) || isTaskTool || part.tool === 'openchamber_image';

    if (!shouldTreatAsFinalized && !isActive && !isTaskTool) {
        return null;
    }

    return (
        <Collapsible ref={rowRef} open={panelOpen}>
            {}
            <div
                className={cn(
                    TOOL_ROW_LAYOUT, 'group/tool pe-2',
                    isMultiFileApplyPatch ? 'flex-wrap items-start cursor-pointer' : 'items-center cursor-pointer',
                )}
                onClick={isMultiFileApplyPatch ? () => onToggle(part.id) : handleMainRowClick}
                onKeyDown={isMultiFileApplyPatch ? (event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    onToggle(part.id);
                } : handleMainKeyDown}
                role="button"
                aria-expanded={isExpanded}
                tabIndex={0}
            >
                <div className={cn('flex gap-1.5', isMultiFileApplyPatch ? 'w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5' : 'items-center flex-shrink-0')}>
                    {isMultiFileApplyPatch ? (
                        <>
                            <div className="flex h-5 flex-shrink-0 items-center gap-1.5">
                                <span className="relative h-3.5 w-3.5 flex-shrink-0">
                                    <span className={cn(
                                        'absolute inset-0 flex items-center justify-center transition-opacity',
                                        isExpanded ? 'opacity-0' : 'group-hover/tool:opacity-0',
                                    )} style={iconStyle}>
                                        {getToolIcon(rowTool, presentation)}
                                    </span>
                                    <DisclosureChevron
                                        expanded={isExpanded}
                                        className={cn(
                                            'absolute inset-0 h-3.5 w-3.5 transition-opacity',
                                            isExpanded ? 'opacity-100' : 'opacity-0 group-hover/tool:opacity-100',
                                        )}
                                    />
                                </span>
                                <MinDurationShineText
                                    active={Boolean(isActive && !isError)}
                                    minDurationMs={300}
                                    className={cn(TOOL_ROW_TITLE_CLASS, 'flex-shrink-0')}
                                    style={titleStyle}
                                >
                                    {displayName}
                                </MinDurationShineText>
                            </div>
                            <ApplyPatchFileButtons
                                currentDirectory={currentDirectory}
                                metadata={metadata}
                                animate={animateTailText}
                                showFileIcons={showToolFileIcons}
                                textClassName={TOOL_ROW_DESCRIPTION_CLASS}
                                openDiffLabel={t('chat.toolPart.openFileDiff')}
                                onFileClick={runtime?.editor ? openApplyPatchFile : undefined}
                            />
                        </>
                    ) : (
                        <>
                            <div
                                className="relative h-5 w-3.5 flex-shrink-0 cursor-pointer"
                                onClick={(event) => { event.stopPropagation(); onToggle(part.id); }}
                            >
                                <div
                                    className={cn(
                                        'absolute inset-0 flex items-center justify-center transition-opacity',
                                        isExpanded && 'opacity-0',
                                        !isExpanded && 'group-hover/tool:opacity-0'
                                    )}
                                    style={iconStyle}
                                >
                                    {getToolIcon(rowTool, presentation)}
                                </div>
                                <div
                                    className={cn(
                                        'absolute inset-0 transition-opacity flex items-center justify-center',
                                        isExpanded && 'opacity-100',
                                        !isExpanded && 'opacity-0 group-hover/tool:opacity-100'
                                    )}
                                >
                                    {isExpanded ? <Icon name="arrow-down-s" className="h-3.5 w-3.5" /> : <Icon name="arrow-right-s" className="h-3.5 w-3.5" />}
                                </div>
                            </div>
                            {!showScriptSummary && (
                                <div className={cn('flex items-center min-w-0 flex-1', quickOpenTarget || taskSessionId ? 'gap-1' : 'gap-2')}>
                                    <MinDurationShineText
                                        active={Boolean(isActive && !isError)}
                                        minDurationMs={300}
                                        className={cn(TOOL_ROW_TITLE_CLASS, 'flex-shrink-0')}
                                        style={titleStyle}
                                        title={displayName}
                                    >
                                        {displayName}
                                    </MinDurationShineText>
                                    {quickOpenTarget ? (
                                        <HoverTooltip label={t('chat.toolPart.openFile')}>
                                            <button
                                                type="button"
                                                onClick={handleQuickOpen}
                                                className={cn(
                                                    'flex-shrink-0 inline-flex h-4 w-4 items-center justify-center rounded transition-opacity',
                                                    'opacity-60 hover:opacity-100 focus-visible:opacity-100',
                                                )}
                                                style={{ color: 'var(--tools-icon)' }}
                                                aria-label={t('chat.toolPart.openFile')}
                                            >
                                                <Icon name="external-link" className="h-3 w-3" />
                                            </button>
                                        </HoverTooltip>
                                    ) : null}
                                    {taskSessionId ? (
                                        <OpenSubtaskButton sessionId={taskSessionId} agent={subagentAgent(input)} isMobile={isMobile} />
                                    ) : null}
                                </div>
                            )}
                            {showsDuration && typeof effectiveTimeStart === 'number' && !header?.durationUnknown ? (
                                <span className={cn('flex-shrink-0 tabular-nums text-muted-foreground', TOOL_ROW_DESCRIPTION_CLASS)}>
                                    <LiveDuration
                                        start={effectiveTimeStart}
                                        end={typeof effectiveTimeEnd === 'number' ? effectiveTimeEnd : undefined}
                                        active={Boolean(isActive && typeof effectiveTimeEnd !== 'number')}
                                    />
                                </span>
                            ) : null}
                            {header?.label ? (
                                <span className={cn('flex-shrink-0 text-muted-foreground', TOOL_ROW_DESCRIPTION_CLASS)}>
                                    {header.label === 'stopped'
                                        ? t('chat.toolPart.background.stoppedLabel')
                                        : t('chat.toolPart.background.label')}
                                </span>
                            ) : null}
                        </>
                    )}
                </div>

                {!isMultiFileApplyPatch && (
                    <div className={cn('flex items-center gap-1 flex-1 min-w-0', TOOL_ROW_DESCRIPTION_CLASS)} style={{ color: 'var(--tools-description)' }}>
                        <div className="flex items-center gap-1 flex-1 min-w-0">
                            {justificationText && (
                                <span
                                    className={cn('min-w-0 truncate', TOOL_ROW_DESCRIPTION_CLASS)}
                                    style={{ color: 'var(--tools-description)' }}
                                    title={justificationText}
                                >
                                    {justificationText}
                                </span>
                            )}
                            {!justificationText && description && (
                                descriptionPath && description === descriptionPath ? (
                                    renderAnimatedPathWithIcon(descriptionPath, animateTailText, false, showToolFileIcons)
                                ) : (
                                    <Text
                                        variant={animateTailText ? 'generate-effect' : 'static'}
                                        className={cn('min-w-0 truncate', TOOL_ROW_DESCRIPTION_CLASS)}
                                        style={{ color: 'var(--tools-title)' }}
                                        title={description}
                                    >
                                        {description}
                                    </Text>
                                )
                            )}
                            {failureDetail ? (
                                <>
                                    {justificationText || description ? (
                                        <span aria-hidden="true" className="flex-shrink-0 text-muted-foreground/60">·</span>
                                    ) : null}
                                    <span
                                        className={cn('max-w-[50%] flex-shrink-0 truncate text-[var(--status-error)]', TOOL_ROW_DESCRIPTION_CLASS)}
                                        title={failureDetail}
                                    >
                                        {failureDetail}
                                    </span>
                                </>
                            ) : null}
                            {diffStats && (
                                <DiffCount added={diffStats.added} removed={diffStats.removed} className="typography-meta" />
                            )}
                            {writeLineCount && (
                                <DiffCount added={writeLineCount} removed={0} hideZero className="typography-meta" />
                            )}
                        </div>
                        {header?.stop ? (
                            <HoverTooltip label={header.stop.ariaLabel}>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    onClick={(event) => { event.stopPropagation(); header.stop?.onStop(); }}
                                    className="-my-0.5 flex-shrink-0 text-[var(--status-error)] hover:text-[var(--status-error)]"
                                    aria-label={header.stop.ariaLabel}
                                >
                                    <Icon name="stop" className="size-3" />
                                    {t('chat.toolPart.background.stopLabel')}
                                </Button>
                            </HoverTooltip>
                        ) : null}
                        <span
                            ref={setHeaderActionsSlot}
                            className="-my-0.5 flex flex-shrink-0 items-center gap-1 opacity-0 transition-opacity empty:hidden group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 [@media(hover:none)]:opacity-100"
                        />
                    </div>
                )}
            </div>

            <CollapsibleContent
                aria-hidden={!isExpanded}
                data-disclosure-overflow=""
                style={{ overflowAnchor: 'none' }}
            >
                <BlockBody onToggle={() => onToggle(part.id)} style={hasCalls ? { paddingBlock: 0 } : undefined}>
                    {children}
                    {hasCalls && (
                        <button
                            type="button"
                            aria-expanded={showScript}
                            className={cn(TOOL_ROW_LAYOUT, 'w-full items-center text-muted-foreground hover:text-foreground', TOOL_ROW_TITLE_CLASS)}
                            onClick={event => {
                                if (!showScript) dispatchRowExpand(event.currentTarget, true);
                                setShowScript(open => !open);
                            }}
                        >
                            <DisclosureChevron expanded={showScript} className="size-3.5" />
                            {t('chat.liveActivity.tool.script')} · {t('chat.toolPart.output')}
                        </button>
                    )}
                    {hasCalls && !showScript ? null : contentCompletion.status === 'whole' ? (
                        <ToolExpandedContent
                            part={part}
                            childCalls={childCalls}
                            state={state}
                            currentDirectory={currentDirectory}
                            isExpanded={isExpanded}
                            onShowPopup={onShowPopup}
                            presentation={presentation}
                            headerActionsSlot={headerActionsSlot}
                        />
                    ) : contentCompletion.status === 'loading' ? (
                        contentCompletion.showProgress ? (
                            <div className="typography-meta text-muted-foreground">
                                {t('chat.toolPart.content.loading')}
                            </div>
                        ) : null
                    ) : (
                        <div className="typography-meta flex items-center gap-2 text-muted-foreground">
                            <span>{t('chat.toolPart.content.loadFailed')}</span>
                            <QuietAction label={t('chat.toolPart.content.retry')} onClick={contentCompletion.retry} />
                        </div>
                    )}
                </BlockBody>
            </CollapsibleContent>
        </Collapsible>
    );
};
