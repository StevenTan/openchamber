import { z } from 'zod';
import type { InputOrigin, Metadata } from './model.js';

const origin = z.enum(['user', 'schedule', 'agent', 'tool-response', 'host']);
const metadataSchema = z.object({ openchamberOrigin: origin.optional() }).nullish();

export const inputOrigin = metadataSchema.transform(metadata => metadata?.openchamberOrigin).parse;
export const inputMetadata = (metadata: Metadata | undefined, value: InputOrigin): Metadata => ({ ...metadata, openchamberOrigin: value });
export const isUserInput = (message: { role?: unknown; origin?: unknown; metadata?: unknown }): boolean =>
  message.role === 'user' && (message.origin ?? inputOrigin(message.metadata)) === 'user';
