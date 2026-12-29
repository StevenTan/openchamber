import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { CHAT_DRAFT_PROJECT_ID } from '@/lib/chatDirectories';
import { useI18n } from '@/lib/i18n';
import { normalizePath } from '@/lib/pathNormalization';
import { useSessionDisplayStore } from '@/stores/useSessionDisplayStore';
import { useSessionFoldersStore } from '@/stores/useSessionFoldersStore';
import { useUIStore } from '@/stores/useUIStore';
import type { SessionMenuSlots } from '../sessions/sessionMenuSlots';
import { setWorkVisibility } from './sectionActions';
import { indexProjectFolders, inheritedWorkVisibility, workVisibilityKey, type WorkVisibilityTarget } from './workVisibility';

type Props = { slots: SessionMenuSlots; target: WorkVisibilityTarget; projectPath?: string };

export function WorkVisibilityMenu({ slots, target, projectPath }: Props): React.ReactNode {
  const { t } = useI18n();
  const enabled = useUIStore((state) => state.sessionWorkEnabled);
  const { projectId } = target;
  const normalizedPath = normalizePath(projectPath);
  const folders = useSessionFoldersStore((state) => normalizedPath ? state.foldersMap[normalizedPath] : undefined);
  const visibility = useSessionDisplayStore((state) => state.workVisibility);
  if (!enabled || projectId === CHAT_DRAFT_PROJECT_ID) return null;
  if (target.kind === 'folder' && !folders?.some((folder) => folder.id === target.folderId)) return null;

  const { Sub, SubTrigger, SubContent, Item } = slots;
  const key = workVisibilityKey(target);
  const index = folders && target.kind !== 'project' ? indexProjectFolders(folders) : undefined;
  const inheritLabel = target.kind === 'project' ? t('sessions.sidebar.work.visibility.default')
    : inheritedWorkVisibility(target, index, visibility)
      ? t('sessions.sidebar.work.visibility.inheritShown')
      : t('sessions.sidebar.work.visibility.inheritHidden');
  const option = (value: boolean | undefined, label: string) => (
    <Item onClick={() => setWorkVisibility(key, value)}>
      <Icon name="check" className={visibility[key] === value ? 'me-1.5 size-4' : 'invisible me-1.5 size-4'} />
      {label}
    </Item>
  );
  return (
    <Sub>
      <SubTrigger>
        <Icon name="eye" className="me-1.5 size-4" />
        {t('sessions.sidebar.work.visibility.title')}
      </SubTrigger>
      <SubContent>
        {option(undefined, inheritLabel)}
        {option(true, t('sessions.sidebar.work.visibility.show'))}
        {option(false, t('sessions.sidebar.work.visibility.hide'))}
      </SubContent>
    </Sub>
  );
}
