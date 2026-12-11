import { create } from 'zustand';

type SidebarBlockDrag = { kind: 'project' | 'section' | null } | { kind: 'folder'; scopeKey: string; parentId: string | null; rowKey: string };

export const useSidebarBlockDragStore = create<SidebarBlockDrag>(() => ({ kind: null }));

export const setSidebarBlockDrag = (kind: 'project' | 'section' | null): void => useSidebarBlockDragStore.setState({ kind }, true);
export const setSidebarFolderDrag = (scopeKey: string, parentId: string | null, rowKey: string): void => useSidebarBlockDragStore.setState({ kind: 'folder', scopeKey, parentId, rowKey }, true);
