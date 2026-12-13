import React from 'react';
import type { TurnDiffActionResult, TurnDiffReference } from '@openchamber/sdk/agent-backends';
import { useFileHistory } from '@/hooks/useFileHistory';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import type { TurnChangedFile } from '../../lib/turns/types';
import { useUIStore } from '@/stores/useUIStore';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { Icon } from '@/components/icon/Icon';
import { HoverTooltip } from '@/components/ui/row-tooltip';
import { useI18n } from '@/lib/i18n';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { hasTextSelectionInside } from '@/lib/textSelection';
import { DiffCount } from '@/components/ui/diff-count';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { useSessionStatus } from '@/sync/sync-context';
import { useChatSessionSelection } from '../../chatColumnSession';
import { dispatchRowExpand } from '../../lib/scroll/timelineScrollIntent';

const EMPTY_REFS: TurnDiffReference[] = [];
const NO_BODIES = new Set<string>();
const PREVIEW_FILES = 3;
const sumStats = (a: number | undefined, b: number | undefined) => a === undefined || b === undefined ? undefined : a + b;
type Failure = Exclude<TurnDiffActionResult, { status: 'success' }> | { status: 'error'; files: string[] };

export const TurnFileChangesCard = React.memo(({ files: suppliedFiles, turnId, fileDiffs = EMPTY_REFS, isLatestTurn = false, isWorking = false }: {
    files?: TurnChangedFile[];
    turnId?: string;
    fileDiffs?: TurnDiffReference[];
    isLatestTurn?: boolean;
    isWorking?: boolean;
}) => {
    const { t } = useI18n();
    const { sessionId, directory } = useChatSessionSelection();
    const runtime = useRuntimeAPIs();
    const status = useSessionStatus(isLatestTurn ? sessionId ?? '' : '', directory ?? undefined);
    const busy = isWorking || (status !== undefined && status.type !== 'idle');
    const history = useFileHistory(sessionId, directory ?? undefined, fileDiffs,
        fileDiffs.length > 0 && !runtime.runtime.isVSCode, NO_BODIES, busy ? 'working' : undefined);
    const files = React.useMemo(() => {
        if (!fileDiffs.length) return suppliedFiles;
        const paths = new Map<string, TurnChangedFile>();
        for (const entry of history.summaries) {
            const previous = paths.get(entry.file!);
            paths.set(entry.file!, { file: entry.file!, additions: sumStats(previous ? previous.additions : 0, entry.additions), deletions: sumStats(previous ? previous.deletions : 0, entry.deletions),
                entryID: previous?.entryID ?? entry.entryID, turnId: previous?.turnId ?? entry.turnId });
        }
        return [...paths.values()];
    }, [fileDiffs.length, history.summaries, suppliedFiles]);
    const [expanded, setExpanded] = React.useState(false);
    const toggleRef = React.useRef<HTMLButtonElement>(null);
    React.useLayoutEffect(() => {
        const toggle = toggleRef.current;
        if (!expanded && toggle && toggle.ownerDocument.activeElement === toggle) toggle.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [expanded]);
    const [pending, setPending] = React.useState(false);
    const [failure, setFailure] = React.useState<Failure | null>(null);
    const effectiveDirectory = useEffectiveDirectory();
    const isMobile = useUIStore(state => state.isMobile);
    const navigateToDiff = useUIStore(state => state.navigateToDiff);
    const openContextDiff = useUIStore(state => state.openContextDiff);
    const setPendingTurnDiffFile = useUIStore(state => state.setPendingTurnDiffFile);
    const mobileActions = useMobileAppActions();

    const openDiff = (file: TurnChangedFile, overview = false) => {
        const selectedTurnId = overview ? turnId : file.turnId ?? turnId;
        if (mobileActions) {
            mobileActions.openChanges({ diffPath: overview ? undefined : file.file, scope: 'turn', turnId: selectedTurnId, entryID: overview ? undefined : file.entryID, sessionId, directory: effectiveDirectory, fileDiffs: fileDiffs.length ? fileDiffs : undefined });
        } else {
            setPendingTurnDiffFile({ file: file.file, sessionId, turnId: selectedTurnId, entryID: overview ? undefined : file.entryID, directory: effectiveDirectory, overview, fileDiffs: fileDiffs.length ? fileDiffs : undefined });
            if (!isMobile && effectiveDirectory) openContextDiff(effectiveDirectory, file.file, false, 'turn');
            else navigateToDiff(file.file, false, 'turn');
        }
    };
    const apply = async (action: 'undo' | 'reapply') => {
        setPending(true);
        try {
            const result = await history.apply(turnId!, action);
            if (result.status !== 'success') setFailure(result);
        } catch { setFailure({ status: 'error', files: [] }); }
        finally { setPending(false); }
    };
    if (runtime.runtime.isVSCode) return null;
    if (!files?.length) return history.error ? <span role="status" className="typography-meta text-muted-foreground">{history.error}</span> : null;
    const action = history.action;
    const unavailable = Boolean(history.error) || history.diffs.some(entry => entry.error || entry.patchOmitted
        || (entry.status === 'deleted' && !entry.beforeNode) || (entry.status === 'added' && !entry.afterNode));
    const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
    const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
    const hasStats = files.every(file => file.additions !== undefined && file.deletions !== undefined);
    const expansionLabel = expanded ? t('chat.changedFiles.actions.showFewer') : t('chat.fileChanges.more', { count: files.length - PREVIEW_FILES });
    const failureMessage = failure?.status === 'conflict' ? t('chat.fileChanges.conflictBody')
        : failure?.status === 'busy' ? t('chat.fileChanges.busy')
        : failure?.status === 'not-latest' ? t('chat.fileChanges.notLatest')
        : failure?.status === 'unavailable' ? t('chat.fileChanges.unavailable') : t('chat.fileChanges.failure');

    return <div data-turn-file-changes="" className="my-2 w-full min-w-0 overflow-hidden rounded-xl border border-edge text-foreground">
        <div className="group/turn-diff-header relative">
            <button type="button" aria-label={t('chat.fileChanges.view')} className="absolute inset-0 cursor-pointer rounded-lg bg-transparent group-hover/turn-diff-header:bg-interactive-hover/30 focus-visible:bg-interactive-hover/30 focus-visible:outline-none"
                onClick={() => openDiff(files[0], true)} />
        <div className="pointer-events-none relative z-10 flex flex-wrap items-center gap-3 px-4 py-3">
            <Icon name="inline-file-changes" className="size-6 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
                <div className="typography-ui-label font-medium">{t(files.length === 1 ? 'chat.fileChanges.editedOne' : 'chat.fileChanges.editedMany', { count: files.length })}</div>
                {hasStats ? <>
                    <DiffCount added={additions} removed={deletions} className="typography-meta group-hover/turn-diff-header:hidden group-focus-within/turn-diff-header:hidden" />
                    <span className="hidden items-center gap-1 typography-meta group-hover/turn-diff-header:inline-flex group-focus-within/turn-diff-header:inline-flex">
                        {t('chat.fileChanges.view')}<Icon name="arrow-right-s" className="size-3.5" />
                    </span>
                </> : null}
            </div>
            <div className="pointer-events-auto ms-auto flex shrink-0 items-center gap-2">
                {isLatestTurn && !busy && action ? <HoverTooltip label={unavailable ? t('chat.fileChanges.unavailable') : t(action === 'undo' ? 'chat.fileChanges.undo' : 'chat.fileChanges.reapply')}>
                    <Button variant="ghost" size="sm" disabled={pending || unavailable} onClick={event => { event.stopPropagation(); void apply(action); }}>
                        {t(action === 'undo' ? 'chat.fileChanges.undo' : 'chat.fileChanges.reapply')}
                        <Icon name={pending ? 'loader-4' : action === 'undo' ? 'arrow-go-back' : 'refresh'} className={pending ? 'size-3.5 animate-spin' : 'size-3.5'} />
                    </Button>
                </HoverTooltip> : null}
                <Button variant="ghost" size="sm" className="rounded-full border border-edge" onClick={event => { event.stopPropagation(); openDiff(files[0], true); }}>{t('chat.fileChanges.view')}</Button>
            </div>
        </div>
        </div>
        <div className="flex flex-col border-t border-edge">
            {(expanded ? files : files.slice(0, PREVIEW_FILES)).map((file, index) => {
                const normalized = file.file.replaceAll('\\', '/');
                const split = normalized.lastIndexOf('/') + 1;
                return <button key={`${file.turnId ?? turnId}:${file.entryID ?? file.file}:${index}`} type="button"
                    className="flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 px-4 py-1 text-start typography-ui-label hover:bg-interactive-hover/60 focus-visible:bg-interactive-hover/60 focus-visible:outline-none"
                    aria-label={t('chat.changedFiles.actions.openFileTitle', { path: file.file })} title={file.file}
                    onClick={event => { event.stopPropagation(); if (!hasTextSelectionInside(event.currentTarget)) openDiff(file); }}>
                    <span dir="ltr" className="min-w-0 flex-1 truncate text-start"><span className="text-muted-foreground">{normalized.slice(0, split)}</span>{normalized.slice(split)}</span>
                    {file.additions !== undefined && file.deletions !== undefined ? <DiffCount added={file.additions} removed={file.deletions} className="typography-meta" /> : null}
                </button>;
            })}
            {files.length > PREVIEW_FILES ? <button ref={toggleRef} type="button" className="flex h-9 w-full cursor-pointer items-center px-4 py-1 text-start typography-ui-label hover:bg-interactive-hover/30 focus-visible:bg-interactive-hover/30 focus-visible:outline-none" aria-expanded={expanded} aria-label={expansionLabel} onClick={event => {
                if (!expanded) dispatchRowExpand(event.currentTarget, true);
                setExpanded(value => !value);
            }}>
                <span className="inline-flex min-w-0 items-center gap-2">
                    <span className="truncate">{expansionLabel}</span>
                    <Icon name={expanded ? 'arrow-up-s' : 'arrow-down-s'} className="size-3.5 shrink-0" />
                </span>
            </button> : null}
        </div>
        <Dialog open={failure !== null} onOpenChange={open => { if (!open) setFailure(null); }}>
            <DialogContent>
                <DialogHeader><DialogTitle>{t(failure?.status === 'conflict' ? 'chat.fileChanges.conflictTitle' : 'chat.fileChanges.failure')}</DialogTitle><DialogDescription>{failureMessage}</DialogDescription></DialogHeader>
                {failure && failure.files.length > 0 ? <ul className="max-h-60 overflow-y-auto text-sm">
                    {failure.files.map(file => <li key={file}><button type="button" className="w-full truncate rounded-md px-2 py-1 text-start hover:bg-interactive-hover" title={file}
                        onClick={() => { const entry = files.find(entry => entry.file === file); if (entry) { setFailure(null); openDiff(entry); } }}>{file}</button></li>)}
                </ul> : null}
                <DialogFooter><Button variant="outline" size="sm" onClick={() => setFailure(null)}>{t('gitView.common.close')}</Button></DialogFooter>
            </DialogContent>
        </Dialog>
    </div>;
});
