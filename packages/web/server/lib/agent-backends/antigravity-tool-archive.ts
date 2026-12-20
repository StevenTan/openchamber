import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { FilePart, ToolPart } from '@openchamber/sdk/conversations/model';
import { z } from 'zod';
import type { ConversationStorage } from './conversation-storage.js';
import { parseProto } from './vendor/protobuf.js';

type Fields = ReturnType<typeof parseProto>;

function nested(fields: Fields, key: number) {
  const bytes = fields.get(key);
  return bytes instanceof Uint8Array ? parseProto(bytes) : new Map<number, number | Uint8Array>();
}

function text(fields: Fields, key: number) {
  const bytes = fields.get(key);
  return bytes instanceof Uint8Array ? Buffer.from(bytes).toString('utf8') : '';
}

function generatedImage(nativePath: string, part: ToolPart, result: Fields): FilePart | undefined {
  const image = nested(result, 4);
  const mime = text(image, 1);
  const uri = text(image, 5);
  if (!mime.startsWith('image/') || !uri.startsWith('file:')) return;
  const directory = path.resolve(path.dirname(nativePath), '../brain', path.basename(nativePath, '.db'));
  try {
    const file = fileURLToPath(uri);
    if (path.dirname(file) !== directory || path.dirname(realpathSync(file)) !== realpathSync(directory)) return;
    const data = readFileSync(file).toString('base64');
    return { type: 'file', id: part.id + '_0', sessionID: part.sessionID, messageID: part.messageID,
      mime, url: `data:${mime};base64,${data}` };
  } catch {
    console.warn('[Antigravity] Could not read the generated image for the tool archive');
    return;
  }
}

function restoredPart(part: ToolPart, nativePath: string, payload: Fields): ToolPart | undefined {
  const state = part.state;
  if (state.status === 'error') {
    const error = text(nested(payload, 31), 2);
    if (error && !state.error) return { ...part, state: { ...state, error } };
    return;
  }
  if (state.status !== 'completed') return;
  const result = nested(nested(payload, 140), 2);
  const output = state.output || text(result, 1);
  const image = part.tool === 'generate_image' && !state.attachments?.length
    ? generatedImage(nativePath, part, result) : undefined;
  if (output === state.output && !image) return;
  return { ...part, state: { ...state, output, ...image && { attachments: [image] } } };
}

export function recoverAntigravityTools(storage: ConversationStorage, nativePath: string, sessionID: string,
  messageIDs: string[], save: (part: ToolPart) => void) {
  if (!messageIDs.length || !existsSync(nativePath)) return;
  try {
    const rows = storage.readSession(sessionID, db => db.all(`SELECT data FROM message_parts
      WHERE message_id IN (SELECT value FROM json_each(?))
        AND json_extract(data, '$.tool') IN ('search_web', 'generate_image', 'manage_task')
        AND json_extract(data, '$.state.metadata.openchamberActivityID') IS NULL
        AND ((json_extract(data, '$.state.status') = 'completed' AND
          (json_extract(data, '$.state.output') = '' OR (json_extract(data, '$.tool') = 'generate_image'
            AND coalesce(json_array_length(data, '$.state.attachments'), 0) = 0)))
          OR json_extract(data, '$.state.error') = '')`, [JSON.stringify(messageIDs)]));
    if (!rows?.length) return;
    const db = new DatabaseSync(nativePath, { readOnly: true });
    try {
      const steps = db.prepare(`SELECT step_payload FROM steps WHERE step_type = 132 AND status IN (3, 4)
        AND instr(metadata, CAST(? AS BLOB)) > 0 ORDER BY idx DESC`);
      for (const row of rows) {
        const part: ToolPart = JSON.parse(z.string().parse(row.data));
        for (const step of steps.iterate(part.callID)) {
          const payload = parseProto(z.instanceof(Uint8Array).parse(step.step_payload));
          const call = nested(nested(payload, 5), 4);
          if (text(call, 1) !== part.callID || text(call, 2) !== part.tool) continue;
          const restored = restoredPart(part, nativePath, payload);
          if (restored) {
            const state = restored.state;
            storage.outputs.fillNativeOutput(restored, state.status === 'completed' ? state.output : state.status === 'error' ? state.error : '');
            save(restored);
          }
          break;
        }
      }
    } finally { db.close(); }
  } catch {
    console.warn('[Antigravity] Could not restore native tool results from conversation history');
  }
}
