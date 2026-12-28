import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { Effect, Schema, type JsonSchema } from 'effect';
import { z } from 'zod';
import { isRecord, isString } from '../shared/guards.js';
import { createMcpRuntime } from '../agent-tool/mcp.js';
import { modelMcpResponse, recordMcpCall, type ResolveMcpContext, type TransportPreview } from '../agent-tool/mcp-context.js';
import type { ToolPermissions } from '../agent-tool/permissions.js';
import { DIRECT_CONTROL_MCP_TOOLS } from '../agent-tool/control-mcp.js';
import { scriptHistoryOutput } from '../agent-tool/output.js';
import { scriptRuntime, scriptOutput, type ScriptTool, type ScriptCall } from './src/execution.js';
import { fetchExtension } from './src/fetch.js';
import { scriptCatalog } from './script-catalog.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_MODEL_OUTPUT_TOKENS, MODEL_OUTPUT_TOKENS } from '../agent-command/src/output.js';
import { scriptModelOutput } from './src/structured-preview.js';

export interface CodeModeSource {
  namespace: string;
  runtime: Pick<ReturnType<typeof createMcpRuntime>, 'createServer'>;
  permission(name: string): string;
  enabled?(): boolean;
}

const input = z.object({ code: z.string(), summary: z.string().optional(), max_output_tokens: z.number().int().min(0).default(MODEL_OUTPUT_TOKENS) });
const json = Schema.decodeUnknownSync(Schema.Json);
const object = Schema.decodeUnknownSync(Schema.JsonObject);

function toolSchema({ properties, required, ...schema }: Tool['inputSchema']): JsonSchema.JsonSchema {
  return { ...schema, ...properties && { properties }, ...required && { required } };
}

function normalizeBrowserDescriptions(value: JsonSchema.JsonSchema | JsonSchema.JsonSchema[]) {
  if ('description' in value && isString(value.description)) {
    value.description = value.description.replaceAll(/\bbrowser_(\w+)/g, 'tools.browser.$1');
  }
  for (const child of Object.values(value)) {
    if (isRecord(child) || Array.isArray(child)) normalizeBrowserDescriptions(child);
  }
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
      (await source.client.listTools()).tools.map(tool => {
        if (source.namespace === 'browser') normalizeBrowserDescriptions(tool);
        return { ...source, tool };
      })))).flat();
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
      const catalog = scriptCatalog(scriptEntries);
      const tool: Tool = { name: 'execute', inputSchema: {
        type: 'object', properties: {
          summary: { type: 'string', description: "Briefly describe this script's purpose in the user's language for the activity row." },
          code: { type: 'string', description: catalog },
          max_output_tokens: { type: 'integer', minimum: 0, default: MODEL_OUTPUT_TOKENS, description: `Estimated final result tokens including JSON (default ${MODEL_OUTPUT_TOKENS}, maximum ${MAX_MODEL_OUTPUT_TOKENS}).` },
        }, required: ['code'], additionalProperties: false,
      }, outputSchema: { type: 'object' },
        description: [
          'Run JavaScript with { code }. See code for callable paths. Default to one exec_command for related quick checks. Use Promise.allSettled for independent slow tasks or independent checks needing separate exit codes. Await calls and return the results needed for reasoning. Pending calls stop when the script ends.',
          'ALL_TOOLS lists available script tools with name (full tools.* path), description, inputSchema and outputSchema. Use find or filter to return only the definitions you need.',
          'In JavaScript, exec_command and write_stdin return the selected text in .output. Set max_output_tokens on the inner call only to limit it.',
          'For shell, Python or patches containing ${...} or backticks, use ordinary JS quotes, e.g. ["dt=1", "echo ${dt}"].join("\\n"). A quoted heredoc cannot prevent JS template interpolation. Escape literal backslashes.',
          'eval is unavailable. Stored JSON persists locally across restarts until deleted or evicted. Omit secrets.',
          'Return JSON values directly. Example: const r = await tools.exec_command({cmd:"echo 42"}); return {n:Number(r.output)}; yields value:{"n":42}. Strings stay strings. Logs and warnings appear in notes.',
          'When truncated=true, value may contain placeholders: …[cut]… shortens a string, [N items omitted] or [N keys omitted] marks gaps, [array of N items] or [object with N keys] replaces a subtree. Clipped text and fallback previews use head and tail. For exact results process the full data in JS or read output_file.',
          'Short forms: tools.exec_command(args), tools.write_stdin(args). Await session helpers: store(key, value, description?), load(key) (undefined if missing), listStores() (all keys, descriptions and byte sizes, newest use first), deleteStore(key) (boolean). fetch(url, init?) returns text(), json(), bytes(), status, ok, url and headers; it uses webfetch permissions.',
        ].join('\n\n'),
      };
      return { tools: [tool, ...entries.filter(entry => entry.namespace === 'openchamber' && entry.tool.name !== 'control').map(entry => entry.tool)] };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const sessionToken = extra.requestInfo?.headers['x-openchamber-session'];
      const meta: NonNullable<typeof extra._meta> = { ...extra._meta, ...sessionToken && { 'openchamber/sessionToken': sessionToken } };
      if (request.params.name !== 'execute') {
        if (request.params.name === 'control') throw new Error('Use tools.openchamber.control inside execute.');
        const control = clients.find(source => source.namespace === 'openchamber');
        if (!control) throw new Error('OpenChamber control tools are unavailable');
        return control.client.callTool({ ...request.params, _meta: meta }, CallToolResultSchema, { signal: extra.signal, timeout: 43_200_000 });
      }
      const context = resolveContext(extra);
      let transportPreview: TransportPreview | undefined;
      const recorded = await recordMcpCall(context, 'openchamber', 'execute', request.params.arguments ?? {}, async (reportProgress, archive) => {
        const { 'openchamber/source': _source, 'openchamber/callID': _callID, ...inheritedMeta } = meta;
        const nestedMeta = { ...inheritedMeta, 'openchamber/codeModeParent': context.callID,
          ...context.messageID && { 'openchamber/source': { messageID: context.messageID, ...context.turnID && { turnID: context.turnID } } } };
        const policy = await permissions.session(context.sessionID);
        await policy.assert({ action: 'execute', resources: ['*'], save: ['*'] }, context.signal);
        const entries = (await inventory()).filter(entry => {
          if (entry.namespace === 'openchamber' && DIRECT_CONTROL_MCP_TOOLS.includes(entry.tool.name)) return false;
          const action = entry.permission(entry.tool.name);
          return !policy.denied(action, ['shell', 'read', 'edit'].includes(action) ? undefined : '*');
        });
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
        const preview = (file: string | null, maxBytes?: number, openchamberPreview?: { messageID: string; callID: string }) => scriptModelOutput(
          { ok: result.ok, truncated: false, output_file: file, ...openchamberPreview && { openchamberPreview } },
          fullOutput, args.max_output_tokens, maxBytes,
        );
        const limit = context.record && context.messageID ? undefined : context.maxResultBytes;
        let visible = preview(saved?.output_file ?? null, limit);
        if (visible.truncated && !visible.output_file) {
          const directory = path.join(policy.directory, '.openchamber', 'tool-output');
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          const file = path.join(directory, `${encodeURIComponent(context.callID)}.json`);
          await fs.writeFile(file, JSON.stringify(result), { mode: 0o600 });
          visible = preview(file, limit);
        }
        transportPreview = (ref, bytes) => preview(visible.output_file, bytes, ref);
        return { structuredContent: object(visible), content: [{ type: 'text' as const, text: JSON.stringify(visible) }, ...files.map(file => {
          const comma = file.uri.indexOf(',');
          return { type: 'image' as const, mimeType: file.mime, data: file.uri.slice(comma + 1) };
        })], _meta: { completedTools, truncated: visible.truncated } };
      });
      return modelMcpResponse(context, recorded, transportPreview);
    });
    return server;
  }, { enableJsonResponse: false });
}
