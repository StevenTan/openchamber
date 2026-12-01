import { randomUUID } from 'node:crypto';
import type { AgentToolCall } from '@openchamber/sdk/agent-backends';
import { z } from 'zod';
import { toolResultMetadata } from './tool-metadata.js';
import type { McpCallContext } from './mcp-context.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const jsonObject = (value: NonNullable<CallToolResult['structuredContent']>) => z.record(z.string(), z.json()).parse(JSON.parse(JSON.stringify(value)));

export function createToolActivity(options: {
  changed(sessionID: string, call: AgentToolCall & { messageID: string }, turnID: string | undefined): Promise<void>;
}) {
  const save = async (sessionID: string, turnID: string | undefined, call: AgentToolCall & { messageID: string }) => {
    await options.changed(sessionID, call, turnID);
  };
  const record = (sessionID: string, callID: string, source: Pick<McpCallContext, 'turnID' | 'partID'> & { messageID: string }): NonNullable<McpCallContext['record']> => async (namespace, name, input, execute) => {
    const { turnID, messageID } = source;
    const parsedInput = jsonObject(input);
    const call: AgentToolCall & { messageID: string } = { id: randomUUID(), callID, namespace, name, input: parsedInput, started: Date.now(), ...turnID && { turnID }, messageID, ...source?.partID && { partID: source.partID } };
    await save(sessionID, turnID, call);
    try {
      const result = await execute(metadata => save(sessionID, turnID, { ...call, metadata: jsonObject(metadata) }));
      const { structuredContent, _meta, ...rest } = result;
      const recorded = { ...rest, content: result.content, ...structuredContent && { structuredContent: jsonObject(structuredContent) }, ..._meta && { _meta: jsonObject(_meta) } };
      await save(sessionID, turnID, { ...call, completed: Date.now(), result: recorded, ...recorded.structuredContent && !result.isError && { metadata: jsonObject(toolResultMetadata(namespace, name, recorded.structuredContent, parsedInput)) } });
      return result;
    } catch (error) {
      await save(sessionID, turnID, { ...call, completed: Date.now(), error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };
  return { record };
}
