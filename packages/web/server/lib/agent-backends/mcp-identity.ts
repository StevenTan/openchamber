import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { questionTool } from '../agent-question/src/plugin.js';
import { AGENT_MCP_SERVERS } from '../agent-tool/catalog.js';
import { collaborationTools } from '../agent-tool/collaboration-tools.js';
import { CONTROL_MCP_TOOLS } from '../agent-tool/control-mcp.js';
import type { McpInvocation, McpCallContext } from '../agent-tool/mcp-context.js';

const configSchema = z.looseObject({ mcpServers: z.record(z.string(), z.unknown()).default({}) });
const openchamberTools = [
  'execute',
  ...CONTROL_MCP_TOOLS.filter(name => name !== 'openchamber_control').map(name => name.slice('openchamber_'.length)),
  ...collaborationTools.map(tool => tool.name),
];

export function createBackendMcpIdentity() {
  let credential: string | undefined;
  return {
    async configure(directory: string, port: number) {
      const file = path.join(directory, 'mcp_config.json');
      const existing = await fs.readFile(file, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const config = configSchema.parse(existing.trim() ? JSON.parse(existing) : {});
      const token = randomBytes(32).toString('base64url');
      const server = (route: string, names: string[]) => ({
        serverUrl: `http://127.0.0.1:${port}${route}`,
        headers: { 'x-openchamber-session': token },
        timeoutSeconds: -1,
        tools: Object.fromEntries(names.map(name => [name, { eager: true }])),
      });
      config.mcpServers.openchamber = server(AGENT_MCP_SERVERS.openchamber.path, openchamberTools);
      config.mcpServers.request = server(AGENT_MCP_SERVERS.request.path, [questionTool.name]);
      const temporary = `${file}.${randomUUID()}`;
      try {
        await fs.writeFile(temporary, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, file);
        credential = token;
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
    authorize(headers: Record<string, string | string[] | undefined>) {
      return credential !== undefined && headers['x-openchamber-session'] === credential;
    },
    resolve(request: McpInvocation, sessionFor: (nativeID: string) => string | undefined): McpCallContext | undefined {
      const header = request.requestInfo?.headers['x-openchamber-session'];
      const token = header ?? request._meta?.['openchamber/sessionToken'];
      if (token === undefined) return;
      if (token !== credential) throw new Error('Invalid OpenChamber MCP credential');
      const nativeID = z.string().min(1).parse(request._meta?.['antigravity.google/conversation_id']);
      const sessionID = sessionFor(nativeID);
      if (!sessionID) throw new Error('Unknown OpenChamber MCP session');
      const source = z.object({ messageID: z.string(), turnID: z.string().optional() }).optional().parse(request._meta?.['openchamber/source']);
      return { sessionID, callID: randomUUID(), signal: request.signal, maxResultBytes: 10_000, ...source };
    },
  };
}
