import React from 'react';
import { Popover } from '@base-ui/react/popover';
import type { Part } from '@/lib/opencode/model';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { GlassRedrawGuard } from '@/components/ui/glass-redraw-guard';
import { dropdownMenuPopupClass } from '@/components/ui/dropdown-menu.styles';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import UserTextPart from '../parts/UserTextPart';
import type { ToolPopupContent } from '../types';

export function UserMessageContextAttachments({ annotationParts, contextParts, contextCount, isMobile, attachmentFilenames, attachmentFiles, onShowPopup }: {
    annotationParts: Part[];
    contextParts: Part[];
    contextCount: number;
    isMobile: boolean;
    attachmentFilenames: readonly string[];
    attachmentFiles: readonly Extract<Part, { type: 'file' }>[];
    onShowPopup: (content: ToolPopupContent) => void;
}) {
    const { t } = useI18n();
    const groups = [
        { kind: 'annotations', parts: annotationParts, icon: 'chat-1' as const, label: t('chat.message.attachments.annotations', { count: annotationParts.length }) },
        { kind: 'contexts', parts: contextParts, icon: 'attachment-2' as const, label: t('chat.message.attachments.contexts', { count: contextCount }) },
    ].filter(group => group.parts.length > 0);
    if (groups.length === 0) return null;
    return <div data-user-context-attachments="" className="flex max-w-full flex-wrap justify-end gap-2">
        {groups.map(group => <Popover.Root key={group.kind}>
            <Popover.Trigger render={<Button variant="ghost" className="max-w-full rounded-full border border-edge bg-transparent font-normal text-muted-foreground" />}>
                <Icon name={group.icon} className="size-4 shrink-0" />
                <span className="truncate">{group.label}</span>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Positioner side="top" align="end" sideOffset={8} className="z-50">
                    <Popover.Popup aria-label={group.label} className={cn(dropdownMenuPopupClass, 'max-h-[min(60dvh,var(--available-height))] w-[min(26rem,calc(100vw-2rem))] overflow-y-auto p-4')}>
                        {group.parts.map((part, index) => <UserTextPart key={part.id} part={part} isMobile={isMobile} messageExpanded
                            onExpandMessage={() => {}} partIndex={index} onTruncationChange={() => {}}
                            attachmentFilenames={attachmentFilenames} attachmentFiles={attachmentFiles} onShowPopup={onShowPopup} />)}
                        <GlassRedrawGuard />
                    </Popover.Popup>
                </Popover.Positioner>
            </Popover.Portal>
        </Popover.Root>)}
    </div>;
}
