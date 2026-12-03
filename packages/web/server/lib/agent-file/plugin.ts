import { AGENT_MCP_SERVERS } from '../agent-tool/catalog.js';
import type { Tool } from '@opencode/schema/tool';
import { FILE_MCP_TOOLS } from './contracts.js';

interface Context {
  tool: {
    transform(run: (tools: { remove(id: string): void; update(id: string, change: (tool: { options?: Tool.Options }) => void): void }) => void): Promise<void>;
  };
  mcp: { transform(run: (servers: { set(name: string, config: { type: 'remote'; url: string; oauth: false; codemode: false; headers: { authorization: string } }): void }) => void): Promise<void> };
}
export default {
  id: 'openchamber-file-tools',
  async setup(ctx: Context) {
    const endpoint = new URL(AGENT_MCP_SERVERS.file.path, process.env.OPENCHAMBER_AGENT_TOOL_URL).href;
    await ctx.tool.transform(tools => {
      for (const name of ['read', 'write', 'edit', 'patch', 'glob', 'grep']) tools.remove(name);
      for (const name of FILE_MCP_TOOLS) tools.update(name, tool => {
        tool.options = { ...tool.options, permission: name === 'file_view_image' ? 'read' : 'edit' };
      });
    });
    await ctx.mcp.transform(servers => {
      servers.set(AGENT_MCP_SERVERS.file.name, { type: 'remote', url: endpoint, oauth: false, codemode: false,
        headers: { authorization: 'Bearer ' + process.env.OPENCHAMBER_AGENT_TOOL_TOKEN } });
    });
  },
};
