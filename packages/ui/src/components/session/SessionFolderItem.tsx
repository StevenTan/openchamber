import React from 'react';
import { cn } from '@/lib/utils';
import type { SessionFolder } from '@/stores/useSessionFoldersStore';
import { useI18n } from '@/lib/i18n';
import { Icon } from "@/components/icon/Icon";
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { InheritedWorkVisibilityMenu } from './sidebar/sections/InheritedWorkVisibilityMenu';
import { contextSessionMenuSlots, dropdownSessionMenuSlots, type SessionMenuSlots } from './sidebar/sessions/sessionMenuSlots';
import { CollapsedActivityIndicator } from './sidebar/sessions/collapsedActivityIndicator';
import { FileTreeChevron } from '@/components/views/files/FileTreeRowParts';
import { sessionTreeRowPaddingLeft } from './sidebar/sessions/sessionTreeGeometry';
import type { CollapsedActivityState } from './sidebar/sessions/collapsedActivityState';

interface SessionFolderItemProps<TSessionNode> {
  folder: SessionFolder;
  displayName?: string;
  sessions: readonly TSessionNode[];
  memberCount?: number;
  projectLabel?: string;
  subFolderItems?: React.ReactNode;
  isCollapsed: boolean;
  collapsedActivityState?: CollapsedActivityState;
  onToggle: () => void;
  onRename: (name: string) => void;
  onDelete: () => void;
  children?: React.ReactNode;
  renderBody?: boolean;
  groupDirectory?: string | null;
  projectId?: string | null;
  mobileVariant?: boolean;
  alwaysShowActions?: boolean;
  isRenaming?: boolean;
  renameDraft?: string;
  onRenameDraftChange?: (value: string) => void;
  onRenameSave?: () => void;
  onRenameCancel?: () => void;
  droppableRef?: (node: HTMLElement | null) => void;
  isDropTarget?: boolean;
  onNewSession?: () => void;
  onNewFolder?: () => void;
  depth?: number;
  canExpand?: boolean;
  hideActions?: boolean;
  archivedBucket?: boolean;
}

const SessionFolderItemBase = <TSessionNode,>({
  folder,
  memberCount,
  projectId,
  projectLabel,
  displayName,
  sessions,
  subFolderItems,
  isCollapsed,
  collapsedActivityState = null,
  onToggle,
  onRename,
  onDelete,
  children,
  renderBody = true,
  mobileVariant = false,
  alwaysShowActions = mobileVariant,
  isRenaming = false,
  renameDraft = '',
  onRenameDraftChange,
  onRenameSave,
  onRenameCancel,
  droppableRef,
  isDropTarget = false,
  onNewSession,
  onNewFolder,
  depth = 0,
  canExpand = true,
  hideActions = false,
  archivedBucket = false,
}: SessionFolderItemProps<TSessionNode>) => {
  const { t } = useI18n();
  const [localRenaming, setLocalRenaming] = React.useState(false);
  const [localDraft, setLocalDraft] = React.useState('');
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const restoreMenuFocusRef = React.useRef(true);


  const renaming = isRenaming || localRenaming;
  const draft = isRenaming ? renameDraft : localDraft;

  const handleStartRename = React.useCallback(() => {
    setLocalDraft(folder.name);
    setLocalRenaming(true);
  }, [folder.name]);

  const handleSaveRename = React.useCallback(() => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== folder.name) {
      onRename(trimmed);
    }
    if (isRenaming && onRenameSave) {
      onRenameSave();
    }
    setLocalRenaming(false);
    setLocalDraft('');
  }, [draft, folder.name, isRenaming, onRename, onRenameSave]);

  const handleCancelRename = React.useCallback(() => {
    if (isRenaming && onRenameCancel) {
      onRenameCancel();
    }
    setLocalRenaming(false);
    setLocalDraft('');
  }, [isRenaming, onRenameCancel]);

  const handleDraftChange = React.useCallback(
    (value: string) => {
      if (isRenaming && onRenameDraftChange) {
        onRenameDraftChange(value);
      } else {
        setLocalDraft(value);
      }
    },
    [isRenaming, onRenameDraftChange],
  );

  React.useEffect(() => {
    if (!isRenaming) return;
    const focusInput = () => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    };
    const frameId = requestAnimationFrame(focusInput);
    const timeoutId = window.setTimeout(focusInput, 0);
    return () => {
      cancelAnimationFrame(frameId);
      window.clearTimeout(timeoutId);
    };
  }, [isRenaming]);

  const folderIconName = isCollapsed ? 'folder' : 'folder-open';
  const toggleable = !renaming && canExpand;
  const finalMenuFocus = () => {
    const restore = restoreMenuFocusRef.current;
    restoreMenuFocusRef.current = true;
    return restore;
  };
  const renderMenuItems = (Item: React.ElementType, slots: SessionMenuSlots) => (
    <>
      {!archivedBucket && onNewSession ? (
        <Item onClick={() => { restoreMenuFocusRef.current = false; onNewSession(); }}>
          <Icon name="add" className="me-1.5 size-4" />
          {t('sessions.sidebar.project.actions.newSession')}
        </Item>
      ) : null}
      {!archivedBucket ? (
        <Item onClick={() => { restoreMenuFocusRef.current = false; handleStartRename(); }}>
          <Icon name="pencil-ai" className="me-1.5 size-4" />
          {t('sessions.sidebar.session.menu.rename')}
        </Item>
      ) : null}
      {!archivedBucket && onNewFolder ? (
        <Item onClick={() => { restoreMenuFocusRef.current = false; if (isCollapsed) onToggle(); onNewFolder(); }}>
          <Icon name="folder-add" className="me-1.5 size-4" />
          {t('sessions.sidebar.folders.newFolderEllipsis')}
        </Item>
      ) : null}
      {!archivedBucket && projectId ? (
        <InheritedWorkVisibilityMenu slots={slots} target={{ kind: 'folder', projectId, folderId: folder.id }} />
      ) : null}
      <Item onClick={onDelete} className="text-destructive focus:text-destructive">
        <Icon name="delete-bin" className="me-1.5 size-4" />
        {archivedBucket
          ? t('sessions.sidebar.folderItem.deleteArchivedInFolderAria', { folderName: folder.name })
          : t('sessions.sidebar.bulkActions.delete')}
      </Item>
    </>
  );

  return (
    <div className="oc-folder">
      <ContextMenu disabled={renaming}>
      <ContextMenuTrigger
        render={<div />}
        ref={droppableRef}
        style={{ paddingInlineStart: sessionTreeRowPaddingLeft(depth) }}
        className={cn(
          'group/folder relative flex items-center justify-between gap-1.5 py-1 min-w-0 rounded-md select-none',
          'cursor-pointer',
          isDropTarget && 'bg-primary/10 ring-1 ring-inset ring-primary/30',
        )}
        onClick={!toggleable ? undefined : (event) => {
          // SAFETY: this handler is attached to the div rendered directly above.
          (event.currentTarget as HTMLElement).blur();
          onToggle();
        }}
        role={!toggleable ? undefined : 'button'}
        tabIndex={!toggleable ? undefined : 0}
        onKeyDown={
          !toggleable
            ? undefined
            : (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onToggle();
                }
              }
        }
        aria-label={!toggleable ? undefined : isCollapsed
          ? t('sessions.sidebar.folderItem.expandAria', { folderName: folder.name })
          : t('sessions.sidebar.folderItem.collapseAria', { folderName: folder.name })}
      >
        <div className={cn(
          'min-w-0 flex items-center gap-0.5 flex-1',
          archivedBucket
            ? (alwaysShowActions ? 'pe-7' : 'group-hover/folder:pe-7 group-has-[:focus-visible]/folder:pe-7')
            : (alwaysShowActions ? 'pe-20' : 'group-hover/folder:pe-20 group-has-[:focus-visible]/folder:pe-20'),
        )}>
          {canExpand
            ? <FileTreeChevron expanded={!isCollapsed} />
            : <span aria-hidden className="size-3.5 flex-shrink-0" />}
          <Icon name={folderIconName} className={cn('ms-1 me-px h-3.5 w-3.5 flex-shrink-0', isDropTarget ? 'text-primary' : 'text-muted-foreground')} />

          {renaming ? (
            <form
              className="flex min-w-0 flex-1 items-center gap-1"

              onPointerDown={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              onSubmit={(event) => {
                event.preventDefault();
                handleSaveRename();
              }}
            >
              <input
                ref={inputRef}
                value={draft}
                onChange={(event) => handleDraftChange(event.target.value)}
                className="flex-1 min-w-0 bg-transparent typography-ui-label outline-none placeholder:text-muted-foreground select-text"
                autoFocus
                placeholder={t('sessions.sidebar.folderItem.namePlaceholder')}
                onClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    handleCancelRename();
                    return;
                  }
                  if (event.key === ' ' || event.key === 'Enter') {
                    event.stopPropagation();
                  }
                }}
              />
              <button
                type="submit"
                className="shrink-0 text-muted-foreground hover:text-foreground"
                onClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
              >
                <Icon name="check" className="size-4" />
              </button>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  handleCancelRename();
                }}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <Icon name="close" className="size-4" />
              </button>
            </form>
          ) : (
            <div className="min-w-0 flex items-center gap-1.5 flex-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className={cn('typography-ui-label font-medium truncate', isDropTarget ? 'text-primary' : 'oc-group-label')}>
                    {displayName ?? folder.name}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={6} className="max-w-xs">
                  {displayName ?? folder.name}
                </TooltipContent>
              </Tooltip>
              <span className="typography-micro text-muted-foreground flex-shrink-0">
                • {memberCount ?? sessions.length}
              </span>
              {projectLabel ? <span className="min-w-0 truncate typography-micro text-muted-foreground">{projectLabel}</span> : null}
              {collapsedActivityState ? (
                <CollapsedActivityIndicator state={collapsedActivityState} />
              ) : null}
            </div>
          )}

        </div>

        {!renaming && (!hideActions || archivedBucket) ? (
          <div
            className={cn(
              'absolute inset-e-0.5 top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5',
              alwaysShowActions
                ? 'opacity-100'
                : 'opacity-0 pointer-events-none group-hover/folder:opacity-100 group-hover/folder:pointer-events-auto group-has-[:focus-visible]/folder:opacity-100 group-has-[:focus-visible]/folder:pointer-events-auto',
            )}
          >
            <div className="flex items-center gap-0.5">
              {!archivedBucket && onNewSession ? (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onNewSession();
                  }}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-interactive-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={t('sessions.sidebar.folderItem.newSessionAria', { folderName: folder.name })}
                  title={t('sessions.sidebar.project.actions.newSession')}
                >
                  <Icon name="add" className="h-3.5 w-3.5" />
                </button>
              ) : null}
              {!archivedBucket ? (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    handleStartRename();
                  }}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-interactive-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={t('sessions.sidebar.folderItem.renameAria', { folderName: folder.name })}
                >
                  <Icon name="pencil-ai" className="h-3 w-3" />
                </button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-interactive-hover/50"
                    aria-label={t('sessions.sidebar.header.actions.more')}
                  >
                    <Icon name="more" className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" finalFocus={finalMenuFocus} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                  {renderMenuItems(DropdownMenuItem, dropdownSessionMenuSlots)}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        ) : null}
      </ContextMenuTrigger>
      <ContextMenuContent finalFocus={finalMenuFocus}>
        {renderMenuItems(ContextMenuItem, contextSessionMenuSlots)}
      </ContextMenuContent>
      </ContextMenu>

      {!isCollapsed && renderBody ? (
        <div className="pb-1">
          {subFolderItems}
          {sessions.length > 0 ? (
            children
          ) : !subFolderItems ? (
            <div className="py-1 ps-1.5 text-start typography-micro text-muted-foreground">
              {t('sessions.sidebar.folderItem.emptyFolder')}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export const SessionFolderItem = (
  /* SAFETY: React.memo preserves the generic component's props and return type. */
  React.memo(SessionFolderItemBase) as <TSessionNode>(
  props: SessionFolderItemProps<TSessionNode>,
  ) => React.ReactElement
);
