import { z } from 'zod';
import { ToolSchema, type Tool, type CallToolRequest, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolPermissionSession } from './permissions.js';

const target = z.string().min(1).describe('Agent ID, absolute task path, or child name');
const message = z.string().min(1);
const spawn = z.strictObject({
  task_name: z.string().regex(/^[a-z0-9_]+$/), message,
  fork_turns: z.enum(['all', 'none']).default('all'), agent: z.string().optional(),
  model: z.string().optional().describe('Model ID, optionally qualified as provider/model'),
  reasoning_effort: z.string().optional().describe('Reasoning variant offered by the selected model'),
});
const send = z.strictObject({ target, message });
type ToolArguments = NonNullable<CallToolRequest['params']['arguments']>;
function operation<N extends string, S extends z.ZodObject>(name: N, schema: S, description: string) {
  const tool = ToolSchema.parse({ name, description, inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) });
  return { name, tool, parse: (args: ToolArguments) => ({ name, input: schema.parse(args) }) };
}
const definitions = [
  operation('spawn_agent', spawn, 'Start a named child and return its ID and task path. Full-history children inherit the current model and reasoning effort. Use fork_turns="none" for a fresh context or model override.'),
  operation('send_message', send, 'Send a message within your agent tree. An idle recipient reads it on its next turn.'),
  operation('followup_task', send, 'Give your child another task, steering its active turn or starting a turn if idle.'),
  operation('list_agents', z.strictObject({
    path_prefix: z.string().optional().describe('Full path of an existing agent (e.g. /root/worker). Lists that agent and its descendants. Omit to list the entire tree.'),
  }), 'List sessions and current status in your agent tree.'),
  operation('wait_agent', z.strictObject({ timeout_ms: z.number().int().min(10000).max(3600000).default(30000) }), 'Wait for incoming agent messages, child results or user input.'),
  operation('interrupt_agent', z.strictObject({ target }), 'Interrupt the current turn of your child. It remains available for follow-ups.'),
];
export const collaborationTools: Tool[] = definitions.map(entry => entry.tool);
export type CollaborationRequest = ReturnType<(typeof definitions)[number]['parse']>;
export const isCollaborationTool = (name: string) => definitions.some(entry => entry.name === name);
export function collaborationRequest(name: string, args: ToolArguments) {
  return definitions.find(entry => entry.name === name)?.parse(args);
}
export type Collaborate = (caller: string, request: CollaborationRequest, policy: ToolPermissionSession, signal: AbortSignal) => Promise<NonNullable<CallToolResult['structuredContent']>>;
