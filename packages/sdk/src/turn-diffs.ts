import { z } from 'zod';

export const fileNodeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), mode: z.number().int() }),
  z.object({ kind: z.literal('symlink'), target: z.string() }),
]);
export type FileNode = z.infer<typeof fileNodeSchema>;

const fileStats = z.object({
  file: z.string(),
  status: z.enum(['added', 'deleted', 'modified']),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  error: z.string().optional(),
  entryID: z.string(),
  patchOmitted: z.enum(['size', 'expired']).optional(),
  beforeNode: fileNodeSchema.optional(),
  afterNode: fileNodeSchema.optional(),
});
export const turnDiffReferenceSchema = z.object({
  turnID: z.string().optional(),
  revision: z.number().optional(),
  error: z.string().optional(),
});
export const recordedTurnDiffEntrySchema = fileStats.extend({ patch: z.string().optional() });
export const recordedTurnDiffSchema = z.object({
  version: z.literal(2),
  sessionID: z.string(),
  turnID: z.string(),
  revision: z.number().optional(),
  entries: z.array(recordedTurnDiffEntrySchema),
  error: z.string().optional(),
  unavailable: z.boolean().optional(),
  directory: z.string().optional(),
  sequence: z.number(),
  action: z.enum(['undo', 'reapply']).optional(),
});
export type TurnDiffReference = z.infer<typeof turnDiffReferenceSchema>;
export const turnDiffActionResultSchema = z.union([
  z.object({ status: z.literal('success'), action: z.enum(['undo', 'reapply']) }),
  z.object({ status: z.enum(['conflict', 'unavailable', 'not-latest', 'busy']), files: z.array(z.string()) }),
]);
export type TurnDiffActionResult = z.infer<typeof turnDiffActionResultSchema>;
