import * as React from 'react';

import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { openContextMenuFromKeyboard } from '@/components/ui/contextMenuKeyboard';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from '@/components/ui/context-menu';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { copyTextToClipboard } from '@/lib/clipboard';
import { isDesktopLocalOriginActive, openDesktopFileInApp, openDesktopPath, openDesktopProjectInApp } from '@/lib/desktop';
import { useI18n } from '@/lib/i18n';
import type { OpenInApp } from '@/lib/openInApps';
import { isFilePathWithinDirectory } from '@/lib/path-utils';
import { isBinaryFile, looksLikeBinaryText } from '@/lib/toolHelpers';
import { getRevealLabelKey, isMacOS } from '@/lib/utils';
import { useOpenInAppsStore } from '@/stores/useOpenInAppsStore';

import { useMarkdownPresentation } from './MarkdownPresentationContext';
import { useOpenMarkdownFile, useRevealMarkdownPath } from './markdownFileReferences';

const getFileLink = (target: EventTarget) => target instanceof Element
  ? target.closest<HTMLElement>('[data-openchamber-file-path], [data-openchamber-folder-path]')
  : null;

interface FileMenuTarget {
  link: HTMLElement;
  anchor: { getBoundingClientRect: () => DOMRect };
}

export function MarkdownFileMenu({ enabled, render }: { enabled: boolean; render: React.ReactElement<React.ComponentProps<'div'>> }) {
  const [target, setTarget] = React.useState<FileMenuTarget | null>(null);

  return (
    <>
      {enabled ? React.cloneElement(render, {
        onMouseDownCapture: (event) => {
          const contextPress = event.button === 2 || (event.button === 0 && event.ctrlKey && isMacOS());
          if (contextPress && getFileLink(event.target)) event.preventDefault();
        },
        onContextMenu: (event) => {
          const link = getFileLink(event.target);
          if (!link) return;
          event.preventDefault();
          if (isDesktopLocalOriginActive()) useOpenInAppsStore.getState().initialize();
          const rect = DOMRect.fromRect({ x: event.clientX, y: event.clientY });
          setTarget({ link, anchor: { getBoundingClientRect: () => rect } });
        },
        onKeyDown: (event) => {
          if (!event.defaultPrevented && getFileLink(event.target)) openContextMenuFromKeyboard(event);
        },
      }) : render}
      {enabled && target && <FileActionsMenu target={target} close={() => setTarget(null)} />}
    </>
  );
}

function FileActionsMenu({ target: { link, anchor }, close }: { target: FileMenuTarget; close: () => void }) {
  const { t } = useI18n();
  const { directory } = useMarkdownPresentation();
  const { files } = useRuntimeAPIs();
  const openFile = useOpenMarkdownFile();
  const revealPath = useRevealMarkdownPath();
  const desktop = isDesktopLocalOriginActive();
  const apps = useOpenInAppsStore((state) => state.availableApps);
  const folder = link.dataset.openchamberFolderPath;
  const path = folder ?? link.dataset.openchamberFilePath!;
  const editors = desktop ? apps.filter((app) => app.id !== 'finder' && app.id !== 'terminal') : [];
  const vscode = editors.find((app) => app.id === 'vscode');
  const options = { directory, allowOutsideWorkspace: !isFilePathWithinDirectory(path, directory) };

  const openDefault = async () => {
    if (!await openDesktopPath(path)) toast.error(t('sidebarFilesTree.toast.operationFailed'));
  };
  const openIn = async (app: OpenInApp) => {
    const openInApp = folder ? openDesktopProjectInApp : openDesktopFileInApp;
    if (!await openInApp(path, app.id, app.appName)) {
      toast.error(t('filesView.toast.openInAppFailed', { app: app.label }));
    }
  };
  const copy = async (contents?: string) => {
    const result = await copyTextToClipboard(contents ?? path);
    if (!result.ok) toast.error(t('filesView.toast.copyFailed'));
    else toast.success(t(contents === undefined ? 'sidebarFilesTree.toast.pathCopied' : 'filesView.editor.toast.contentsCopied'));
  };
  const { readFile, downloadFile } = files;
  const copyContents = readFile && !folder && !isBinaryFile(path) ? async () => {
    try {
      const { content } = await readFile(path, options);
      if (looksLikeBinaryText(content)) toast.error(t('filesView.toast.copyFailed'));
      else await copy(content);
    } catch {
      toast.error(t('filesView.toast.copyFailed'));
    }
  } : null;
  const download = downloadFile && !folder ? () => {
    void downloadFile(path, options).catch(() => toast.error(t('filesView.toast.saveFailed')));
  } : null;

  return (
    <ContextMenu open onOpenChange={(open) => { if (!open) close(); }}>
      <ContextMenuContent anchor={anchor} finalFocus={() => link}>
        <ContextMenuItem onClick={() => {
          if (folder) void openDefault();
          else void openFile(link.dataset.openchamberFileRef!, path, false, link.dataset.openchamberFileRefKind === 'href' ? 'href' : 'path');
        }}>
          {t(folder ? 'chat.markdown.fileMenu.openFolder' : 'chat.toolPart.openFile')}
        </ContextMenuItem>
        {vscode && (
          <ContextMenuItem onClick={() => void openIn(vscode)}>
            <Icon name={vscode.icon} className="size-4" />
            {t('openInApp.actions.openInAria', { app: vscode.label })}
          </ContextMenuItem>
        )}
        {desktop && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>{t('chat.markdown.fileMenu.openWith')}</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem onClick={() => void openDefault()}>{t('sidebarFilesTree.menu.openInDefaultApp')}</ContextMenuItem>
              {editors.map((app) => (
                <ContextMenuItem key={app.id} onClick={() => void openIn(app)}>
                  <Icon name={app.icon} className="size-4" />
                  {app.label}
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        <ContextMenuSeparator />
        {download && <ContextMenuItem onClick={download}>{t('chat.markdown.fileMenu.saveAs')}</ContextMenuItem>}
        <ContextMenuItem onClick={() => void copy()}>{t('sidebarFilesTree.menu.copyPath')}</ContextMenuItem>
        {copyContents && <ContextMenuItem onClick={() => void copyContents()}>{t('filesView.editor.copyFileContents')}</ContextMenuItem>}
        {desktop && revealPath && <ContextMenuItem onClick={() => revealPath(path)}>{t(getRevealLabelKey())}</ContextMenuItem>}
      </ContextMenuContent>
    </ContextMenu>
  );
}
