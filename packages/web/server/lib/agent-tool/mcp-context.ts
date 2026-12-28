import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolRequest, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolOutput } from './output.js';
import type { createPatchDrafts } from '../agent-file/patch-drafts.js';
import { z } from 'zod';
import { MAX_MODEL_OUTPUT_TOKENS, modelOutput } from '../agent-command/src/output.js';

export type McpInvocation = Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, '_meta' | 'requestId' | 'signal' | 'requestInfo'>;
export type McpProgress = (metadata: NonNullable<CallToolResult['structuredContent']>) => Promise<void>;
export interface McpCallContext {
  maxResultBytes?: number;
  sessionID: string;
  callID: string;
  signal: AbortSignal;
  messageID?: string | undefined;
  partID?: string | undefined;
  turnID?: string | undefined;
  patchDrafts?: ReturnType<typeof createPatchDrafts>;
  record?<Result extends CallToolResult>(namespace: string, name: string, input: NonNullable<CallToolRequest['params']['arguments']>, execute: (progress: McpProgress, output?: ToolOutput) => Promise<Result>): Promise<Result>;
}
export type ResolveMcpContext = (request: McpInvocation) => McpCallContext;

const modelPreview = z.looseObject({
  head: z.string(), tail: z.string(), omitted_bytes: z.number(), output_file: z.string().nullable(),
});

export type TransportPreview = (reference: { messageID: string; callID: string }, maxBytes: number) => NonNullable<CallToolResult['structuredContent']>;

export function modelMcpResponse(context: McpCallContext, result: CallToolResult, render?: TransportPreview): CallToolResult {
  const first = result.content[0];
  const value = result.structuredContent;
  if (!context.maxResultBytes || !context.record || !context.messageID || !value ||
      first?.type !== 'text' || Buffer.byteLength(first.text) <= context.maxResultBytes) return result;
  const commandPreview: TransportPreview = (openchamberPreview, bytes) => {
    const { head, tail, ...fields } = modelPreview.parse(value);
    return modelOutput({ ...fields, truncated: true, openchamberPreview }, head + tail, MAX_MODEL_OUTPUT_TOKENS, bytes);
  };
  const preview = (render ?? commandPreview)({ messageID: context.messageID, callID: context.callID }, context.maxResultBytes);
  return { ...result, structuredContent: preview, content: [{ type: 'text', text: JSON.stringify(preview) }, ...result.content.slice(1)] };
}

export const recordMcpCall = <Result extends CallToolResult>(context: McpCallContext, namespace: string, name: string, input: NonNullable<CallToolRequest['params']['arguments']>, execute: (progress: McpProgress, output?: ToolOutput) => Promise<Result>): Promise<Result> =>
  context.record ? context.record(namespace, name, input, execute) : execute(async () => {});
