import React from 'react';

import { useMobileAppActions } from '@/apps/mobileAppContext';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import type { AttachmentOpenTarget } from '@/lib/messages/attachmentPreview';
import { getDirectoryForFilePath, isFilePathWithinDirectory } from '@/lib/path-utils';
import { getLanguageFromExtension, looksLikeBinaryText } from '@/lib/toolHelpers';
import { MAX_OPEN_FILE_BYTES } from '@/lib/fileOpenLimits';
import { toastContextFileOpenFailure } from '@/lib/contextFileOpenGuard';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useI18n } from '@/lib/i18n';
import { toast } from '@/components/ui';
import { useOpenTrackerItem } from '@/components/sourceBoard/openTrackerItem';
import { useUIStore } from '@/stores/useUIStore';
import type { ToolPopupContent } from '@/components/chat/message/types';

type ShowPopup = (content: ToolPopupContent) => void;

const pendingReads = new WeakMap<ShowPopup, symbol>();

export function useOpenAttachment(onShowPopup: ShowPopup | undefined) {
    const runtime = React.useContext(RuntimeAPIContext);
    const mobileActions = useMobileAppActions();
    const effectiveDirectory = useEffectiveDirectory();
    const openTrackerItem = useOpenTrackerItem();
    const { t } = useI18n();
    const ownRead = React.useRef<symbol | null>(null);
    React.useEffect(() => () => {
        if (onShowPopup && pendingReads.get(onShowPopup) === ownRead.current) pendingReads.delete(onShowPopup);
    }, [onShowPopup]);

    return React.useCallback(async (target: AttachmentOpenTarget, event?: { metaKey: boolean; ctrlKey: boolean; currentTarget?: HTMLElement }) => {
        if (onShowPopup) pendingReads.delete(onShowPopup);
        if (target.kind === 'external') {
            openTrackerItem(target.url, effectiveDirectory, event);
            return;
        }
        if (target.kind === 'popup') {
            const image = target.popup.image;
            const origin = event?.currentTarget?.querySelector('img');
            if (image && origin) {
                onShowPopup?.({ ...target.popup, image: { ...image, origin } });
            } else {
                onShowPopup?.(target.popup);
            }
            return;
        }
        if (target.kind === 'disk-text' && onShowPopup && runtime?.files.readFile) {
            const request = Symbol();
            ownRead.current = request;
            pendingReads.set(onShowPopup, request);
            const runtimeKey = getRuntimeKey();
            const current = () => pendingReads.get(onShowPopup) === request && runtimeKey === getRuntimeKey();
            const options = {
                directory: effectiveDirectory,
                allowOutsideWorkspace: !isFilePathWithinDirectory(target.path, effectiveDirectory),
                fresh: true,
            };
            try {
                const stat = await runtime.files.statFile?.(target.path, options);
                if (!current()) return;
                if (stat && stat.size > MAX_OPEN_FILE_BYTES) {
                    toastContextFileOpenFailure(target.path, { reason: 'too-large-size', sizeBytes: stat.size });
                    return;
                }
                const { content } = await runtime.files.readFile(target.path, options);
                if (!current()) return;
                if (!looksLikeBinaryText(content)) {
                    onShowPopup({ open: true, title: target.title, content, language: getLanguageFromExtension(target.title) || undefined });
                    return;
                }
            } catch {
                if (current()) toast.error(t('filesView.error.readFileFailed'));
                return;
            } finally {
                if (pendingReads.get(onShowPopup) === request) pendingReads.delete(onShowPopup);
            }
        }
        if (runtime?.editor) {
            void runtime.editor.openFile(target.path);
            return;
        }
        const directory = effectiveDirectory || getDirectoryForFilePath(effectiveDirectory, target.path);
        useUIStore.getState().openContextFile(directory, target.path);
        mobileActions?.openFiles();
    }, [effectiveDirectory, mobileActions, onShowPopup, openTrackerItem, runtime, t]);
}
