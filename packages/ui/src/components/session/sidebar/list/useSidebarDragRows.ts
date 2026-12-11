import { useMemo } from 'react';
import type { SessionFoldersMap } from '@/stores/useSessionFoldersStore';
import type { ProjectSection } from '../projects/sessionProjectRender';
import type { VisibleSidebarSection } from '../sections/sectionMembership';
import { PROJECTS_CAPTION_COLLAPSE_KEY, sidebarSectionActivityKey } from '../sessionSidebarRowModel';
import { useSidebarBlockDragStore } from './blockDrag';

export const useSidebarDragRows = (
  projects: readonly ProjectSection[], sections: readonly VisibleSidebarSection[],
  collapsedProjects: Set<string>, collapsedActivities: Set<string>, collapsedFolders: Set<string>, foldersMap: SessionFoldersMap,
) => {
  const drag = useSidebarBlockDragStore();
  const rowCollapsedProjects = useMemo(() => (drag.kind === 'project' || drag.kind === 'section'
    ? new Set(projects.map((section) => section.project.id)) : collapsedProjects), [drag.kind, projects, collapsedProjects]);
  const rowCollapsedActivities = useMemo(() => (drag.kind === 'section'
    ? new Set<string>(['chats', 'pinned', 'work', 'timeline', PROJECTS_CAPTION_COLLAPSE_KEY, ...sections.flatMap((section) => (
      section.kind === 'custom' ? [sidebarSectionActivityKey(section.section.id)] : []))])
    : collapsedActivities), [drag.kind, collapsedActivities, sections]);
  const rowCollapsedFolders = useMemo(() => (drag.kind === 'folder'
    ? new Set([...collapsedFolders, ...(foldersMap[drag.scopeKey] ?? []).filter((folder) => (folder.parentId ?? null) === drag.parentId).map((folder) => folder.id)])
    : collapsedFolders), [drag, collapsedFolders, foldersMap]);
  return { blockDrag: drag.kind, rowCollapsedProjects, rowCollapsedActivities, rowCollapsedFolders };
};
