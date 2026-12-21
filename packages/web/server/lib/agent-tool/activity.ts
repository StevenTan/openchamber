import { randomUUID } from 'node:crypto';
import type { AgentToolCall } from '@openchamber/sdk/agent-backends';
import { z } from 'zod';
import { toolResultMetadata } from './tool-metadata.js';
import { isString } from '../shared/object-guards.js';
import { scriptHistoryOutput, ToolOutput } from './output.js';
import type { McpCallContext, McpInvocation } from './mcp-context.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const jsonObject = (value: NonNullable<CallToolResult['structuredContent']>) => z.record(z.string(), z.json()).parse(JSON.parse(JSON.stringify(value)));

export function createToolActivity(options: {
  allocateOutput?(sessionID: string, messageID: string, activityID: string): string;
  changed(sessionID: string, call: AgentToolCall & { messageID: string }, turnID: string | undefined): Promise<void>;
}) {
  const save = async (sessionID: string, turnID: string | undefined, call: AgentToolCall & { messageID: string }) => {
    await options.changed(sessionID, call, turnID);
  };
  const record = (sessionID: string, callID: string, source: Pick<McpCallContext, 'turnID' | 'partID'> & { messageID: string }, request?: McpInvocation): NonNullable<McpCallContext['record']> => async (namespace, name, input, execute) => {
    const { turnID, messageID } = source;
    const parent = request?._meta?.['openchamber/codeModeParent'];
    const nested = isString(parent);
    const parsedInput = jsonObject(input);
    const call: AgentToolCall & { messageID: string } = { id: randomUUID(), callID, namespace, name, input: parsedInput, started: Date.now(), ...turnID && { turnID }, messageID, ...source?.partID && { partID: source.partID },
      ...nested && { metadata: { codeModeParent: parent } } };
    await save(sessionID, turnID, call);
    const allocate = options.allocateOutput;
    const archive = allocate && !nested ? new ToolOutput(() => allocate(sessionID, messageID, call.id)) : undefined;
    try {
      const result = await execute(metadata => save(sessionID, turnID, { ...call, metadata: { ...jsonObject(metadata), ...call.metadata } }), archive);
      const { structuredContent, _meta, ...rest } = result;
      const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
      const content = nested ? [
        { type: 'text' as const, text: scriptHistoryOutput(text) },
        ...result.content.filter(item => item.type !== 'text'),
      ] : result.content;
      const recorded = { ...rest, content, ...structuredContent && { structuredContent: jsonObject(structuredContent) }, ..._meta && { _meta: jsonObject(_meta) } };
      const toolOutput = await archive?.save(text);
      const metadata = recorded.structuredContent && !result.isError ? toolResultMetadata(namespace, name, recorded.structuredContent, parsedInput) : {};
      await save(sessionID, turnID, { ...call, completed: Date.now(), result: recorded, metadata: jsonObject({ ...metadata, ...call.metadata, ...toolOutput && { toolOutput } }) });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const toolOutput = await archive?.save(message);
      await save(sessionID, turnID, { ...call, completed: Date.now(), error: nested ? scriptHistoryOutput(message) : message, ...toolOutput && { metadata: { toolOutput } } });
      throw error;
    }
  };
  return { record };
}
