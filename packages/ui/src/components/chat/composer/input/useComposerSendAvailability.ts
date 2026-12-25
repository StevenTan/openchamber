import type { useComposerLanguage } from './useComposerLanguage';
import type { useComposerSessionScope } from './useComposerSessionScope';
import type { useComposerSessionLifecycle } from './useComposerSessionLifecycle';
import type { useComposerQueueState } from './useComposerQueueState';
import type { useComposerInlineContext } from './useComposerInlineContext';
import type { useComposerEditorState } from './useComposerEditorState';
import type { useComposerDraftText } from './useComposerDraftText';
import React from 'react';
import type { Message } from '@/lib/agent/model';
import { useSessionMessagesSelector } from '@/sync/sync-context';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useBtwStore } from '@/stores/useBtwStore';
import { useIsPageWaiting } from '@/sync/global-blocking-requests';
import { selectComposerQueue } from '../../composer/submit/buildOutgoingMessage';
import { useSideChatDraft } from '../../sideChatDraft';

type Dependencies = {
    language: Pick<ReturnType<typeof useComposerLanguage>, 'linkedReferences'>;
    draftText: Pick<ReturnType<typeof useComposerDraftText>, 'hasText' | 'composerText'>;
    editorState: Pick<ReturnType<typeof useComposerEditorState>, 'composerRef'>;
    sessionScope: Pick<ReturnType<typeof useComposerSessionScope>, 'attachedFiles' | 'draftStarter' | 'isBtwActive' | 'currentSessionId' | 'currentSessionDirectoryForSync' | 'btwPanel'>;
    inlineContext: Pick<ReturnType<typeof useComposerInlineContext>, 'hasDrafts'>;
    queueState: Pick<ReturnType<typeof useComposerQueueState>, 'queuedMessages'>;
    sessionLifecycle: Pick<ReturnType<typeof useComposerSessionLifecycle>, 'sessionPhase'>;
};

function hasUnfinishedTransfer(messages: Message[]) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role === 'user' || message.role === 'assistant') return false;
        if (message.role === 'compaction' && message.metadata?.transferredFrom) {
            return !message.metadata.openchamberImported && message.status !== 'completed';
        }
    }
    return false;
}

export function useComposerSendAvailability({
    draftText, editorState, sessionScope, inlineContext, queueState, sessionLifecycle,
    language,
}: Dependencies) {
    const { linkedReferences } = language;
    const sideChatDraft = useSideChatDraft();
    const { hasText, composerText } = draftText;
    const { composerRef } = editorState;
    const { attachedFiles, draftStarter, isBtwActive, currentSessionId, btwPanel } = sessionScope;
    const { hasDrafts } = inlineContext;
    const { queuedMessages } = queueState;
    const { sessionPhase } = sessionLifecycle;

    // A linked reference is attached context, not decoration: the submission
    // builder serializes it into the outgoing message, so a composer holding
    // only one of those chips is not empty and has to be sendable on its own.
    // BTW sends strip every reference, so the gate stays out of BTW.
    const hasLinkedReferences = linkedReferences.length > 0;
    const hasAttachments = Boolean(draftStarter) || attachedFiles.length > 0 || hasDrafts || (!isBtwActive && hasLinkedReferences);
    const hasContent = hasText || hasAttachments;

    const composerQueuedMessages = selectComposerQueue(queuedMessages);

    const hasQueuedMessages = !isBtwActive && composerQueuedMessages.length > 0;

    const preparingBtwSend = useBtwStore((state) => Boolean(currentSessionId && state.byParent[currentSessionId]?.pendingSend));

    const pendingFirstSend = useSessionUIStore((s) => (currentSessionId ? s.pendingDraftSends.get(currentSessionId) ?? null : null));

    const transferPending = useSessionMessagesSelector(currentSessionId ?? '', sessionScope.currentSessionDirectoryForSync ?? undefined, hasUnfinishedTransfer);
    const sendBlocked = Boolean(pendingFirstSend) || transferPending;
    const canSend = (hasContent || hasQueuedMessages) && !(isBtwActive && (btwPanel.creating || preparingBtwSend)) && !sendBlocked && !sideChatDraft?.preparing;

    const canAbort = sessionPhase !== 'idle' && !pendingFirstSend;

    const isPageWaiting = useIsPageWaiting(currentSessionId);

    const getCurrentInputSnapshot = React.useCallback(() => {
        const currentMessage = composerRef.current?.getValue() ?? composerText.get();
        return {
            message: currentMessage,
            hasContent: currentMessage.trim().length > 0 || hasAttachments,
        };
    }, [composerText, composerRef, hasAttachments]);

    return {
        getCurrentInputSnapshot, pendingFirstSend, sendBlocked,
        composerQueuedMessages, hasQueuedMessages, isPageWaiting, hasContent, hasLinkedReferences, canAbort, canSend,
    };
}
