import React from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { cn } from '@/lib/utils';
import { ROW_SORT_TRANSITION } from '../rowDrag';
import { folderSortGroup, folderSortId, type FolderSortData } from './folderSort';

export const SortableSessionFolder: React.FC<{
  folderId: string;
  scopeKey: string;
  parentId: string | null;
  rowKey: string;
  disabled: boolean;
  children: React.ReactNode;
}> = ({ folderId, scopeKey, parentId, rowKey, disabled, children }) => {
  const data: FolderSortData = { type: 'folder-sort', folderId, scopeKey, parentId, rowKey, sortGroup: folderSortGroup(rowKey, scopeKey, parentId) };
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, node, transform, transition, isDragging } = useSortable({
    id: folderSortId(rowKey), disabled, data: { ...data, element: () => node.current }, transition: ROW_SORT_TRANSITION,
  });
  const setRef = React.useCallback((element: HTMLElement | null) => {
    setNodeRef(element);
    setActivatorNodeRef(element);
  }, [setActivatorNodeRef, setNodeRef]);
  return <div
    ref={setRef}
    style={{ transform: CSS.Translate.toString(transform), transition }}
    className={cn('touch-pan-y select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50', !disabled && 'cursor-grab active:cursor-grabbing', isDragging && 'opacity-0')}
    {...attributes}
    {...listeners}
    onTouchStartCapture={listeners ? (event) => {
      event.stopPropagation();
      listeners.onTouchStart(event);
    } : undefined}
  >{children}</div>;
};
