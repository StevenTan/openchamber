import { useCallback, useContext, useState } from 'react';
import { toast } from '@/components/ui';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useI18n } from '@/lib/i18n';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { PanelWorkspaceDirectoryContext } from '@/lib/workspace/panelOwner';
import { useConfigStore } from '@/stores/useConfigStore';
import { usePanelWorkspaceApi, normalizeContextPanelDirectoryKey } from '@/stores/useUIStore';
import { createSideChat, discardSideChat } from '@/lib/sideChats';
import { useChatColumnActions, useChatSessionSelection } from '@/components/chat/chatColumnSession';
import { chatQuoteDraft } from '@/lib/chatQuoteDraft';
import { useInlineCommentDraftStore } from '@/stores/useInlineCommentDraftStore';
import { createChatDraftIdentity, getChatDraftIdentityKey, readChatDraft, writeChatDraft } from '@/lib/chatDraftPersistence';
import { useInputStore } from '@/sync/input-store';
import { useConversationBackend } from '@/hooks/useConversationBackend';
import { usePinnedComposerSelection } from '@/components/chat/pinnedComposerSelection';
import { useSelectionStore } from '@/sync/selection-store';
import { buildContextPanelTabID } from '@/stores/ui/contextTabs';
import { useLinkedReferenceDrafts } from '@/components/chat/composer/linkedReferenceDrafts';

export function useNewSideChat() {
  const workspace = usePanelWorkspaceApi();
  const hostDirectory = useContext(PanelWorkspaceDirectoryContext);
  const { sessionId: parentSessionId } = useChatSessionSelection();
  const effectiveDirectory = useEffectiveDirectory();
  const panelDirectory = hostDirectory ?? effectiveDirectory;
  const backend = useConversationBackend();
  const { pinned } = useChatColumnActions();
  const pinnedSelection = usePinnedComposerSelection({ enabled: pinned, sessionId: parentSessionId, directory: panelDirectory ?? null });
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const create = useCallback(async (quote?: { text: string; directory: string }) => {
    if (!panelDirectory || pending) return;
    const runtime = getRuntimeKey();
    const state = workspace.getState();
    const config = useConfigStore.getState();
    const model = pinnedSelection ? pinnedSelection.model : config.currentProviderId && config.currentModelId
      ? { providerId: config.currentProviderId, modelId: config.currentModelId } : null;
    const selection = backend.backendID === 'antigravity' ? {
      backendID: backend.backendID,
      agent: 'antigravity',
      model: backend.modelID ? { providerID: 'antigravity', id: backend.modelID, variant: backend.variant } : undefined,
    } : {
      backendID: backend.backendID,
      agent: pinnedSelection?.agent ?? (parentSessionId ? useSelectionStore.getState().getSessionAgentPick(parentSessionId) : null) ?? config.currentAgentName,
      model: model ? { providerID: model.providerId, id: model.modelId, variant: pinnedSelection ? pinnedSelection.variant : config.currentVariantSelection.override === null ? null : config.currentVariant } : undefined,
    };
    setPending(true);
    const dedupeKey = `creating-side-chat:${crypto.randomUUID()}`;
    const tabID = buildContextPanelTabID('chat', dedupeKey);
    const directory = quote?.directory ?? panelDirectory;
    const composer = createChatDraftIdentity(runtime, directory, dedupeKey);
    const draft = { key: dedupeKey, parentSessionId, backendID: backend.backendID, attachmentTarget: { current: composer } };
    const picks = useSelectionStore.getState();
    if (selection.agent) picks.saveSessionAgentSelection(dedupeKey, selection.agent);
    if (selection.model) {
      picks.saveSessionModelSelection(dedupeKey, selection.model.providerID, selection.model.id);
      if (selection.agent) picks.saveAgentModelVariantForSession(dedupeKey, selection.agent, selection.model.providerID, selection.model.id, selection.model.variant);
    }
    if (quote) {
      const attached = useInlineCommentDraftStore.getState().addDraft({ directory, sessionKey: dedupeKey }, chatQuoteDraft(quote.text));
      if (!attached) toast.error(t('inlineComment.toast.noRoom'));
    }
    state.openContextPanelTab(panelDirectory, { mode: 'chat', dedupeKey, targetDirectory: directory, creatingSideChat: true, sideChatDraft: draft, label: t('contextPanel.chat.newTab') });
    if (composer) useInputStore.getState().requestComposerFocus(composer);
    try {
      const session = await createSideChat(parentSessionId, quote?.directory ?? panelDirectory, selection, runtime, t('contextPanel.chat.newTab'));
      if (getRuntimeKey() !== runtime) return;
      const current = workspace.getState();
      const directoryKey = normalizeContextPanelDirectoryKey((current.contextPanelHostDirectory ?? panelDirectory).trim());
      if (!current.contextPanelByDirectory[directoryKey]?.tabs.some(tab => tab.id === tabID)) {
        await discardSideChat(session.id, session.directory, runtime);
        return;
      }
      const latestPicks = useSelectionStore.getState();
      const agent = latestPicks.getSessionAgentSelection(dedupeKey);
      const model = latestPicks.getSessionModelSelection(dedupeKey);
      if (agent) latestPicks.pickSessionAgent(session.id, agent);
      if (model) {
        latestPicks.saveSessionModelSelection(session.id, model.providerId, model.modelId);
        latestPicks.pickSessionModel(session.id, model.providerId, model.modelId);
        if (agent) latestPicks.saveAgentModelVariantForSession(session.id, agent, model.providerId, model.modelId, latestPicks.getAgentModelVariantForSession(dedupeKey, agent, model.providerId, model.modelId));
      }
      const comments = useInlineCommentDraftStore.getState();
      const drafts = comments.consumeDrafts({ directory, sessionKey: dedupeKey });
      comments.restoreDrafts({ directory: session.directory, sessionKey: session.id }, drafts.map(item => ({ ...item, sessionKey: session.id })));
      const destination = createChatDraftIdentity(runtime, session.directory, session.id);
      draft.attachmentTarget.current = destination;
      if (composer && destination) {
        const saved = readChatDraft(composer);
        writeChatDraft(destination, saved.text, saved.confirmedMentions);
        writeChatDraft(composer, '', new Set());
        const input = useInputStore.getState();
        input.moveAttachedFiles(composer, destination);
        if (input.attachmentDraftKey === getChatDraftIdentityKey(composer)) input.selectAttachmentDraft(destination);
        useLinkedReferenceDrafts.getState().move(composer, destination);
      }
      state.openContextPanelTab(panelDirectory, {
        mode: 'chat', dedupeKey: `session:${session.id}`, targetDirectory: session.directory ?? quote?.directory ?? effectiveDirectory,
        sessionTitleFallback: t('sessions.sidebar.header.actions.newSession'),
        discardOnClose: true,
        sideChatDraft: draft,
      });
      state.closeContextPanelTab(panelDirectory, tabID);
      latestPicks.clearSessionSelections(dedupeKey);
    } catch (error) {
      if (getRuntimeKey() === runtime) {
        const description = error instanceof Error ? error.message : String(error);
        toast.error(t('contextPanel.chat.createFailed'), { description });
        const current = workspace.getState();
        const directoryKey = normalizeContextPanelDirectoryKey((current.contextPanelHostDirectory ?? panelDirectory).trim());
        if (current.contextPanelByDirectory[directoryKey]?.tabs.some(tab => tab.id === tabID)) {
          state.openContextPanelTab(panelDirectory, { mode: 'chat', dedupeKey, targetDirectory: directory, creatingSideChat: true, sideChatDraft: { ...draft, error: description }, label: t('contextPanel.chat.newTab') });
        }
      }
    } finally {
      setPending(false);
    }
  }, [workspace, panelDirectory, parentSessionId, pending, effectiveDirectory, backend.backendID, backend.modelID, backend.variant, pinnedSelection, t]);
  return { create, pending };
}
