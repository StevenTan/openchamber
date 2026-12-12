import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from '@/components/ui/context-menu';
import { useFileOpenInApps } from '@/hooks/useFileOpenInApps';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { copyTextToClipboard } from '@/lib/clipboard';
import { isBrowserClientRuntime, openDesktopFileInApp, openDesktopPath } from '@/lib/desktop';
import { useI18n } from '@/lib/i18n';
import type { OpenInApp } from '@/lib/openInApps';
import { getRevealLabelKey } from '@/lib/utils';

export function FilePathMenuItems({ path, relativePath }: { path: string; relativePath?: string }) {
  const { t } = useI18n();
  const { files, runtime } = useRuntimeAPIs();
  const { local, apps } = useFileOpenInApps();
  const vscode = apps.find(app => app.id === 'vscode');
  const openIn = async (app: OpenInApp) => {
    if (!await openDesktopFileInApp(path, app.id, app.appName)) toast.error(t('filesView.toast.openInAppFailed', { app: app.label }));
  };
  const copy = async (value: string, relative: boolean) => {
    const result = await copyTextToClipboard(value);
    if (result.ok) toast.success(t(relative ? 'filesView.toast.relativePathCopied' : 'sidebarFilesTree.toast.pathCopied'));
    else toast.error(t('sidebarFilesTree.toast.copyFailed'));
  };
  return <>
    {vscode && <ContextMenuItem onClick={() => void openIn(vscode)}>
      <Icon name={vscode.icon} className="me-2 size-4" /> {t('openInApp.actions.openInAria', { app: vscode.label })}
    </ContextMenuItem>}
    {local && <ContextMenuSub>
      <ContextMenuSubTrigger><Icon name="apps" className="me-2 size-4" /> {t('chat.markdown.fileMenu.openWith')}</ContextMenuSubTrigger>
      <ContextMenuSubContent>
        <ContextMenuItem onClick={() => {
          void openDesktopPath(path).then(opened => { if (!opened) toast.error(t('sidebarFilesTree.toast.operationFailed')); });
        }}>{t('sidebarFilesTree.menu.openInDefaultApp')}</ContextMenuItem>
        {apps.map(app => <ContextMenuItem key={app.id} onClick={() => void openIn(app)}>
          <Icon name={app.icon} className="me-2 size-4" /> {app.label}
        </ContextMenuItem>)}
      </ContextMenuSubContent>
    </ContextMenuSub>}
    <ContextMenuItem onClick={() => void copy(path, false)}>
      <Icon name="link" className="me-2 size-4" /> {t('sidebarFilesTree.menu.copyPath')}
    </ContextMenuItem>
    {relativePath !== undefined && <ContextMenuItem onClick={() => void copy(relativePath, true)}>
      <Icon name="file-copy-2" className="me-2 size-4" /> {t('filesView.tree.menu.copyRelativePath')}
    </ContextMenuItem>}
    {files.revealPath && !isBrowserClientRuntime(runtime.platform) && <ContextMenuItem onClick={() => {
      void files.revealPath?.(path).catch(() => toast.error(t('sidebarFilesTree.toast.revealFailed')));
    }}>
      <Icon name="folder-received" className="me-2 size-4" /> {t(getRevealLabelKey())}
    </ContextMenuItem>}
  </>;
}
