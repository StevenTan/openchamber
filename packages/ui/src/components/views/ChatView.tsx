import React from 'react';
import { ChatContainer } from '@/components/chat/ChatContainer';
import { ChatErrorBoundary } from '@/components/chat/ChatErrorBoundary';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { DisplayedWorkspaceContext } from '@/lib/workspace/panelOwner';
import { SideChatDraftContext, type SideChatDraft } from '@/components/chat/sideChatDraft';

type ChatViewProps = {
    active?: boolean;
    readOnly?: boolean;
    pinnedSession?: { sessionId: string | null; directory: string | null };
    sideChatDraft?: SideChatDraft;
    registerParentSessionBack?: (handler: (() => void) | null) => void;
};

export const ChatView: React.FC<ChatViewProps> = ({
    active = true,
    readOnly = false,
    pinnedSession,
    sideChatDraft,
    registerParentSessionBack,
}) => {
    const workspace = React.useContext(DisplayedWorkspaceContext);
    const currentSessionId = useSessionUIStore((state) => (pinnedSession || workspace ? null : state.currentSessionId));
    const draftContext = React.useMemo(() => sideChatDraft ? {
        draft: sideChatDraft, preparing: !pinnedSession?.sessionId, attachmentTarget: sideChatDraft.attachmentTarget,
    } : null, [sideChatDraft, pinnedSession?.sessionId]);

    return (
        <SideChatDraftContext.Provider value={draftContext}>
        <ChatErrorBoundary sessionId={pinnedSession?.sessionId ?? workspace?.sessionId ?? currentSessionId ?? undefined}>
            <ChatContainer
                active={active}
                readOnly={readOnly}
                pinnedSession={pinnedSession}
                registerParentSessionBack={registerParentSessionBack}
            />
        </ChatErrorBoundary>
        </SideChatDraftContext.Provider>
    );
};
