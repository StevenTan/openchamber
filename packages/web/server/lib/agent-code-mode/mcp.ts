import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { Effect, Schema, type JsonSchema } from 'effect';
import { z } from 'zod';
import { createMcpRuntime } from '../agent-tool/mcp.js';
import { modelMcpResponse, recordMcpCall, type ResolveMcpContext } from '../agent-tool/mcp-context.js';
import type { ToolPermissions } from '../agent-tool/permissions.js';
import { DIRECT_CONTROL_MCP_TOOLS } from '../agent-tool/control-mcp.js';
import { scriptHistoryOutput } from '../agent-tool/output.js';
import { scriptRuntime, scriptOutput, type ScriptTool, type ScriptCall } from './src/execution.js';
import { fetchExtension } from './src/fetch.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_MODEL_OUTPUT_TOKENS, MODEL_OUTPUT_TOKENS, modelOutput } from '../agent-command/src/output.js';

export interface CodeModeSource {
  namespace: string;
  runtime: Pick<ReturnType<typeof createMcpRuntime>, 'createServer'>;
  permission(name: string): string;
  enabled?(): boolean;
}

const input = z.object({ code: z.string(), max_output_tokens: z.number().int().min(0).default(MODEL_OUTPUT_TOKENS) });
const json = Schema.decodeUnknownSync(Schema.Json);
const object = Schema.decodeUnknownSync(Schema.JsonObject);

function toolSchema({ properties, required, ...schema }: Tool['inputSchema']): JsonSchema.JsonSchema {
  return { ...schema, ...properties && { properties }, ...required && { required } };
}


export function createCodeModeMcpRuntime(
  sources: readonly CodeModeSource[],
  resolveContext: ResolveMcpContext,
  permissions: ToolPermissions,
) {
  return createMcpRuntime(async () => {
    const clients = await Promise.all(sources.map(async source => {
      const child = await source.runtime.createServer();
      const [local, remote] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'openchamber-code-mode', version: '1.0.0' });
      await child.connect(remote);
      await client.connect(local);
      return { ...source, client, child };
    }));
    const inventory = async () => (await Promise.all(clients.filter(source => source.enabled?.() !== false).map(async source =>
      (await source.client.listTools()).tools.map(tool => ({ ...source, tool }))))).flat();
    const server = new Server({ name: 'openchamber-code-mode', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.onclose = () => { void Promise.all(clients.map(async ({ client, child }) => { await client.close(); await child.close(); })); };

    const descriptor = (entry: Awaited<ReturnType<typeof inventory>>[number], invoke: ScriptTool['execute']): ScriptTool => ({
      id: `${entry.namespace}_${entry.tool.name}`, path: `${entry.namespace}.${entry.tool.name}`,
      description: entry.tool.description ?? '', input: toolSchema(entry.tool.inputSchema),
      output: entry.tool.outputSchema ? toolSchema(entry.tool.outputSchema) : {}, execute: invoke,
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const entries = await inventory();
      const scriptEntries = entries.filter(entry => entry.namespace !== 'openchamber' || !DIRECT_CONTROL_MCP_TOOLS.includes(entry.tool.name));
      const tool: Tool = { name: 'execute', inputSchema: { type: 'object', properties: { code: { type: 'string' }, max_output_tokens: { type: 'integer', minimum: 0, default: MODEL_OUTPUT_TOKENS, description: `Final text budget only (default ${MODEL_OUTPUT_TOKENS}, maximum ${MAX_MODEL_OUTPUT_TOKENS} tokens, 4 UTF-8 bytes each). Read head and tail, omitted_bytes counts the gap. See output_file for the full JSON result.` } }, required: ['code'], additionalProperties: false }, outputSchema: { type: 'object' },
        description: [
          'Run JavaScript with { code }. Await calls whose results matter; run independent calls with Promise.allSettled. Return the results needed for reasoning. Pending calls stop when the script ends.',
          'In JavaScript, exec_command and write_stdin return the selected text in .output. Set max_output_tokens on the inner call only to limit it.',
          'Example code\nconst r = await tools.openchamber_commands.exec_command({cmd:"echo 42"}); return Number(r.output) + 1;\nThe outer execute result has head="43", tail="", omitted_bytes=0 and truncated=false. Read output_file for the full result when truncated.',
          'Use each direct tool definition for its purpose and JSON arguments. Call the same arguments through tools.<namespace>.<tool>(args). The direct name is <namespace>_<tool>, optionally prefixed with mcp_. For example, mcp_openchamber_commands_exec_command maps to tools.openchamber_commands.exec_command. The available paths are listed below.',
          'Prefer direct command and file calls for multiline scripts, source code and patches. fetch(url, init?) returns text(), json(), bytes(), status, ok, url and headers; it uses webfetch permissions.',
          'Available JavaScript paths:\n' + scriptEntries.map(entry => `tools.${entry.namespace}.${entry.tool.name}`).join('\n'),
        ].join('\n\n'),
      };
      return { tools: [tool, ...entries.filter(entry => entry.namespace === 'openchamber').map(entry => entry.tool)] };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const sessionToken = extra.requestInfo?.headers['x-openchamber-session'];
      const meta: NonNullable<typeof extra._meta> = { ...extra._meta, ...sessionToken && { 'openchamber/sessionToken': sessionToken } };
      if (request.params.name !== 'execute') {
        const control = clients.find(source => source.namespace === 'openchamber');
        if (!control) throw new Error('OpenChamber control tools are unavailable');
        return control.client.callTool({ ...request.params, _meta: meta }, CallToolResultSchema, { signal: extra.signal, timeout: 43_200_000 });
      }
      const context = resolveContext(extra);
      const recorded = await recordMcpCall(context, 'openchamber', 'execute', request.params.arguments ?? {}, async (reportProgress, archive) => {
        const { 'openchamber/source': _source, 'openchamber/callID': _callID, ...inheritedMeta } = meta;
        const nestedMeta = { ...inheritedMeta, 'openchamber/codeModeParent': context.callID,
          ...context.messageID && { 'openchamber/source': { messageID: context.messageID, ...context.turnID && { turnID: context.turnID } } } };
        const policy = await permissions.session(context.sessionID);
        await policy.assert({ action: 'execute', resources: ['*'], save: ['*'] }, context.signal);
        const entries = (await inventory()).filter(entry => (entry.namespace !== 'openchamber' || !DIRECT_CONTROL_MCP_TOOLS.includes(entry.tool.name)) && !policy.denied(entry.permission(entry.tool.name), '*'));
        const tools = entries.map(entry => descriptor(entry, args => Effect.tryPromise({ try: async signal => {
          const { toolSummary: _toolSummary, ...arguments_ } = object(args);
          const result = CallToolResultSchema.parse(await entry.client.callTool({ name: entry.tool.name, arguments: arguments_, _meta: { ...nestedMeta, 'openchamber/callID': randomUUID() } }, CallToolResultSchema, { signal, timeout: 43_200_000 }));
          const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
          if (result.isError) throw new Error(text);
          const value = json(result.structuredContent ?? (text || null));
          return { value,
            files: result.content.filter(part => part.type === 'image').map(part => ({ type: 'file' as const, uri: `data:${part.mimeType};base64,${part.data}`, mime: part.mimeType })),
          };
        }, catch: error => error })));
        const network = fetchExtension(
          (url, metadata) => Effect.tryPromise({ try: signal => policy.assert({ action: 'webfetch', resources: [url], save: ['*'], metadata }, signal), catch: error => error }),
          url => policy.denied('webfetch', url) ? Effect.fail(new Error(`Permission denied: webfetch ${url}`)) : Effect.void,
        );
        const progress = (update: { completedTools: number; fetchCall?: ScriptCall }, text?: string) => Effect.tryPromise({
          try: async () => {
            await reportProgress(object(text !== undefined && update.fetchCall
              ? { ...update, fetchCall: { ...update.fetchCall, output: scriptHistoryOutput(text) } } : update));
            if (extra._meta?.progressToken !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: {
              progressToken: extra._meta.progressToken, progress: update.completedTools,
              message: JSON.stringify({ completedTools: update.completedTools }),
            } });
          }, catch: error => error,
        }).pipe(Effect.orDie);
        const args = input.parse(request.params.arguments);
        const { result, completedTools, files } = await Effect.runPromise(scriptRuntime(tools, progress, [network]).execute(args.code), { signal: extra.signal });
        const fullOutput = scriptOutput(result);
        const saved = await archive?.save(JSON.stringify(result));
        const preview = (file: string | null) => modelOutput({ ok: result.ok, truncated: false, output_file: file }, fullOutput, args.max_output_tokens, context.record && context.messageID ? undefined : context.maxResultBytes);
        let visible = preview(saved?.output_file ?? null);
        if (visible.truncated && !visible.output_file) {
          const directory = path.join(policy.directory, '.openchamber', 'tool-output');
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          const file = path.join(directory, `${encodeURIComponent(context.callID)}.json`);
          await fs.writeFile(file, JSON.stringify(result), { mode: 0o600 });
          visible = preview(file);
        }
        return { structuredContent: object(visible), content: [{ type: 'text' as const, text: JSON.stringify(visible) }, ...files.map(file => {
          const comma = file.uri.indexOf(',');
          return { type: 'image' as const, mimeType: file.mime, data: file.uri.slice(comma + 1) };
        })], _meta: { completedTools, truncated: visible.truncated } };
      });
      return modelMcpResponse(context, recorded);
    });
    return server;
  }, { enableJsonResponse: false });
}
