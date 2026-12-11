import React from 'react';
import type { Active, DragEndEvent } from '@dnd-kit/core';
import { folderSortId, type FolderSortData } from '@/components/session/sidebar/folders/folderSort';
import { copyDragSource, useRowDragSensors } from '@/components/session/sidebar/rowDrag';
import type { SessionSidebarHeldRow } from '@/components/session/sidebar/SessionSidebarRows';
import type { SessionSidebarRow } from '@/components/session/sidebar/sessionSidebarRowModel';
import { setSidebarBlockDrag, setSidebarFolderDrag } from '@/components/session/sidebar/list/blockDrag';
import { useSessionFoldersStore } from '@/stores/useSessionFoldersStore';
import { onMeasuredFrame } from '@/lib/timing/onMeasuredFrame';

// SAFETY: the mobile sorting context contains only SortableSessionFolder drag sources and targets.
const folderData = (active: Pick<Active, 'data'>): FolderSortData => active.data.current as FolderSortData;

export const useMobileFolderSorting = (
  rows: readonly SessionSidebarRow[], scrollElement: HTMLElement | null,
  heldRowRef: React.RefObject<SessionSidebarHeldRow | null>,
) => {
  const sensors = useRowDragSensors({ keyboard: true });
  const [copy, setCopy] = React.useState<Element | null>(null);
  const cancelFold = React.useRef<(() => void) | null>(null);
  const ids = React.useMemo(() => rows.flatMap((row) => row.kind === 'folder-header' ? [folderSortId(row.key)] : []), [rows]);
  React.useEffect(() => () => {
    cancelFold.current?.();
    setSidebarBlockDrag(null);
  }, []);
  const holdRow = (rowKey: string, top: number): void => {
    heldRowRef.current = scrollElement ? { key: rowKey, offset: top - scrollElement.getBoundingClientRect().top } : null;
  };
  const start = ({ active }: { active: Active }): void => {
    setCopy(copyDragSource(active.data.current));
    const data = folderData(active);
    cancelFold.current = onMeasuredFrame(() => active.rect.current.initial, (rect) => {
      cancelFold.current = null;
      holdRow(data.rowKey, rect.top);
      setSidebarFolderDrag(data.scopeKey, data.parentId, data.rowKey);
    });
  };
  const finish = (active: Active, top: number | undefined): void => {
    setCopy(null);
    cancelFold.current?.();
    cancelFold.current = null;
    if (top !== undefined) holdRow(folderData(active).rowKey, top);
    setSidebarBlockDrag(null);
  };
  const end = ({ active, over }: DragEndEvent): void => {
    finish(active, over && active.id !== over.id ? active.rect.current.translated?.top : active.rect.current.initial?.top);
    if (!over || active.id === over.id) return;
    const source = folderData(active);
    const target = folderData(over);
    if (source.sortGroup !== target.sortGroup) return;
    const store = useSessionFoldersStore.getState();
    const folders = store.getFoldersForScope(source.scopeKey);
    const from = folders.findIndex((folder) => folder.id === source.folderId);
    const to = folders.findIndex((folder) => folder.id === target.folderId);
    store.reorderFolder(source.scopeKey, source.folderId, target.folderId, from < to ? 'after' : 'before');
  };
  return { sensors, copy, ids, start, end, cancel: ({ active }: { active: Active }) => finish(active, active.rect.current.initial?.top) };
};
