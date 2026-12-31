import React from 'react';
import type { CheckpointDetails } from '@openchamber/sdk/conversations/http';
import { getSessionBackend } from '@/lib/agent/active';
import type { Message } from '@/lib/opencode/model';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { checkpointContent } from '@/components/chat/message/checkpointContent';

export function useCheckpoint(message: Extract<Message, { role: 'compaction' }>, requested: boolean) {
    const { sessionID, id } = message;
    const [loaded, setLoaded] = React.useState<{
        details: CheckpointDetails;
        content: Awaited<ReturnType<typeof checkpointContent>>;
    } | null>();
    const details = loaded && loaded.details;
    const content = loaded?.content;
    const [failed, setFailed] = React.useState(false);
    const needsInput = requested && details === undefined && !failed;
    React.useEffect(() => {
        if (!needsInput) return;
        const current = captureRuntimeInstance();
        let active = true;
        const read = async () => {
            const directory = useSessionUIStore.getState().getDirectoryForSession(sessionID);
            const client = getSessionBackend(sessionID).client;
            const result = await client.getCheckpoint?.(sessionID, id, directory);
            if (!active || !current()) return;
            const data = result ? { details: result, content: await checkpointContent(result, message) } : null;
            if (active && current()) setLoaded(data);
        };
        void read().catch(() => {
            if (active && current()) setFailed(true);
        });
        return () => { active = false; };
    }, [needsInput, sessionID, id, message]);

    return { details, content, failed, retry: () => setFailed(false) };
}
