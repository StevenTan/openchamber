import React from 'react';
import { DndContext, DragOverlay, MeasuringStrategy } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { sessionFolderCollision } from '@/components/session/sidebar/folders/sessionFolderCollision';
import { keepRowInList, ROW_DRAG_AUTO_SCROLL } from '@/components/session/sidebar/rowDrag';
import { RowDragPreview } from '@/components/session/sidebar/RowDragPreview';
import type { SessionSidebarHeldRow } from '@/components/session/sidebar/SessionSidebarRows';
import type { SessionSidebarRow } from '@/components/session/sidebar/sessionSidebarRowModel';
import { useMobileFolderSorting } from '@/hooks/useMobileFolderSorting';

const MODIFIERS = [keepRowInList];
const MEASURING = { droppable: { strategy: MeasuringStrategy.Always } };

export const MobileFolderSorting: React.FC<{
  rows: readonly SessionSidebarRow[];
  scrollElement: HTMLElement | null;
  heldRowRef: React.RefObject<SessionSidebarHeldRow | null>;
  children: React.ReactNode;
}> = ({ rows, scrollElement, heldRowRef, children }) => {
  const { sensors, copy, ids, start, end, cancel } = useMobileFolderSorting(rows, scrollElement, heldRowRef);
  return <DndContext sensors={sensors} collisionDetection={sessionFolderCollision} modifiers={MODIFIERS}
    autoScroll={ROW_DRAG_AUTO_SCROLL} measuring={MEASURING} onDragStart={start} onDragEnd={end}
    onDragCancel={cancel}>
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>{children}</SortableContext>
    <DragOverlay dropAnimation={null}>{copy ? <RowDragPreview copy={copy} /> : null}</DragOverlay>
  </DndContext>;
};
