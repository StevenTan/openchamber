import { z } from 'zod';

const fileStats = z.object({
  file: z.string(),
  status: z.enum(['added', 'deleted', 'modified']),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  error: z.string().optional(),
  entryID: z.string(),
  patchOmitted: z.enum(['size', 'expired']).optional(),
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
});
export type TurnDiffReference = z.infer<typeof turnDiffReferenceSchema>;
