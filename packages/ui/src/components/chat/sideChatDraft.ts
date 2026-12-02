import React from 'react';
import type { ChatDraftIdentity } from '@/lib/chatDraftPersistence';

export type SideChatDraft = {
  key: string;
  parentSessionId: string | null;
  backendID: string;
  attachmentTarget: { current: ChatDraftIdentity | null };
  error?: string;
};

export const SideChatDraftContext = React.createContext<{
  draft: SideChatDraft;
  preparing: boolean;
  attachmentTarget: React.RefObject<ChatDraftIdentity | null>;
} | null>(null);

export const useSideChatDraft = () => React.useContext(SideChatDraftContext);
