import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

function restorePreview() {
  const { conversationId, toolCall, result, error } = z.object({
    conversationId: z.string(), toolCall: z.object({ name: z.string().startsWith('mcp_') }),
    result: z.string(), error: z.string().optional(),
  }).parse(JSON.parse(readFileSync(0, 'utf8')));
  if (error || !result.includes('"openchamberPreview"')) return;
  const { openchamberPreview: ref } = z.object({
    openchamberPreview: z.object({ messageID: z.string(), callID: z.uuid() }),
  }).parse(JSON.parse(result));
  const root = z.string().parse(process.argv[2]);
  const index = new DatabaseSync(path.join(root, 'index.sqlite'), { readOnly: true });
  try {
    const session = index.prepare("SELECT id FROM conversations WHERE backend_id = 'antigravity' AND native_id = ?").get(conversationId);
    if (!session) return;
    const db = new DatabaseSync(path.join(root, 'sessions', encodeURIComponent(z.string().parse(session.id)) + '.sqlite'), { readOnly: true });
    try {
      const row = db.prepare(`SELECT json_extract(data, '$.state.output') AS output FROM message_parts
        WHERE message_id = ? AND json_extract(data, '$.callID') = ?
          AND json_extract(data, '$.tool') = ? AND json_extract(data, '$.state.status') = 'completed'
          AND json_extract(data, '$.state.metadata.openchamberActivityID') IS NOT NULL`)
        .get(ref.messageID, ref.callID, toolCall.name.slice(4));
      if (row) return { overwriteResult: z.string().parse(row.output) };
    } finally { db.close(); }
  } finally { index.close(); }
}

try {
  process.stdout.write(JSON.stringify(restorePreview() ?? {}));
} catch {
  process.stdout.write('{}');
}
