import type { ConversationApi, ConversationContextOptions } from './conversation-contract.js';
import type { SessionMetadata } from '../openchamber-sessions/session-metadata-store.js';

export type BackendID = 'opencode' | 'antigravity';
export interface BackendRuntime {
  id: BackendID;
  providers: readonly string[];
  conversations(options: ConversationContextOptions): ConversationApi;
}

export interface BackendAdapter extends BackendRuntime {
  archive: {
    setArchived(id: string, archived: boolean): Promise<void>;
    readArchivedAt(id: string, options?: { signal?: AbortSignal | undefined }): Promise<number | null | undefined>;
  };
  metadata: {
    read(id: string, options?: { directory?: string; signal?: AbortSignal | undefined }): Promise<SessionMetadata | null>;
    write(id: string, metadata: SessionMetadata | undefined, options?: { directory?: string }): Promise<void>;
  };
}
