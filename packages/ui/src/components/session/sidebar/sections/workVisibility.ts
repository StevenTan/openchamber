import type { SessionFolder } from '@/stores/useSessionFoldersStore';
import { findWorkFolderId, type SidebarProjectFolders, type SidebarWorkRef } from '../works/sidebarWorks';

export type WorkVisibilityTarget =
  | { kind: 'project'; projectId: string }
  | { kind: 'folder'; projectId: string; folderId: string }
  | { kind: 'session'; projectId: string | null; sessionId: string };

const folderKey = (projectId: string, folderId: string) => `folder:${projectId}:${folderId}`;

export const workVisibilityKey = (target: WorkVisibilityTarget): string => {
  if (target.kind === 'session') return `session:${target.sessionId}`;
  if (target.kind === 'folder') return folderKey(target.projectId, target.folderId);
  return `project:${target.projectId}`;
};

export const indexProjectFolders = (folders: readonly SessionFolder[]): SidebarProjectFolders => {
  const byMember = new Map<string, string>();
  const parents = new Map<string, string | null>();
  for (const folder of folders) {
    parents.set(folder.id, folder.parentId ?? null);
    for (const memberId of folder.sessionIds) byMember.set(memberId, folder.id);
  }
  return { byMember, parents };
};

type Visibility = Readonly<Record<string, boolean>>;

const resolveAncestors = (projectId: string | null, folderId: string | null, folders: SidebarProjectFolders | undefined, visibility: Visibility): boolean => {
  if (!projectId) return true;
  for (let depth = 0; folders && folderId && depth < folders.parents.size; depth++) {
    const key = folderKey(projectId, folderId);
    if (visibility[key] !== undefined) return visibility[key];
    folderId = folders.parents.get(folderId) ?? null;
  }
  return visibility[`project:${projectId}`] ?? true;
};

export const inheritedWorkVisibility = (target: WorkVisibilityTarget, folders: SidebarProjectFolders | undefined, visibility: Visibility): boolean => {
  if (target.kind === 'project') return true;
  const folderId = target.kind === 'folder' ? folders?.parents.get(target.folderId) : folders?.byMember.get(target.sessionId);
  return resolveAncestors(target.projectId, folderId ?? null, folders, visibility);
};

export const isWorkVisible = (ref: SidebarWorkRef, foldersByProject: ReadonlyMap<string, SidebarProjectFolders>, visibility: Visibility): boolean => {
  if (ref.kind === 'session' && visibility[ref.key] !== undefined) return visibility[ref.key];
  const folders = ref.projectId ? foldersByProject.get(ref.projectId) : undefined;
  return resolveAncestors(ref.projectId, findWorkFolderId(ref, foldersByProject), folders, visibility);
};
