import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { commandTools, scriptCommandOutput, type CommandArguments, type CommandResult, type RuntimeResult, type CommandToolContext, type CommandToolName } from "./contracts.js";
import { modelOutput, truncateOutput } from "./output.js";
import { createMcpRuntime } from "../../agent-tool/mcp.js";
import { modelMcpResponse, recordMcpCall, type ResolveMcpContext } from "../../agent-tool/mcp-context.js";

export function createCommandMcpRuntime(
  execute: (tool: CommandToolName, input: CommandArguments, context: CommandToolContext) => Promise<RuntimeResult>,
  resolveContext: ResolveMcpContext,
  target: "model" | "script",
) {
  return createMcpRuntime(() => createCommandMcpServer(execute, resolveContext, target));
}

function createCommandMcpServer(
  execute: (tool: CommandToolName, input: CommandArguments, context: CommandToolContext) => Promise<RuntimeResult>,
  resolveContext: ResolveMcpContext,
  target: "model" | "script",
) {
  const server = new McpServer({ name: "openchamber-commands", version: "1.0.0" });
  for (const name of ["exec_command", "write_stdin", "clock_sleep", "store", "load", "list_stores", "delete_store"] as const) {
    if (target === "model" && (name === "list_stores" || name === "delete_store")) continue;
    const definition = commandTools[name];
    const scriptCommand = target === "script" && "scriptInput" in definition;
    server.registerTool(name, {
      description: definition.description,
      inputSchema: scriptCommand ? definition.scriptInput : definition.input,
      outputSchema: scriptCommand ? scriptCommandOutput : definition.output,
    }, async (input: CommandArguments, extra: RequestHandlerExtra<ServerRequest, ServerNotification>): Promise<CallToolResult> => {
      const context = resolveContext(extra);
      let scriptResult: CommandResult | undefined;
      const recorded = await recordMcpCall(context, "openchamber_commands", name, input, async (_, archive) => {
        const result = await execute(name, input, { ...context, archive });
        if ("storeDescription" in result) {
          const { storeDescription, ...snapshot } = result;
          return { structuredContent: snapshot, content: [{ type: "text" as const, text: JSON.stringify(snapshot) }], _meta: { storeDescription } };
        }
        if (!("output" in result)) return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        const { output, output_file, ...state } = result;
        const limit = "max_output_tokens" in input ? input.max_output_tokens : undefined;
        if (target === "script") {
          const clipped = limit === undefined ? undefined : truncateOutput(output, limit);
          scriptResult = clipped?.truncated ? { ...result, ...clipped } : result;
          return { structuredContent: state, content: [{ type: "text" as const, text: output }] };
        }
        const transportOnly = context.record && context.messageID;
        const visible = modelOutput({ ...state, output_file: output_file ?? null }, output, limit, transportOnly ? undefined : context.maxResultBytes);
        return { structuredContent: visible, content: [{ type: "text" as const, text: JSON.stringify(visible) }], _meta: { truncated: visible.truncated } };
      });
      if (scriptResult) return { structuredContent: scriptResult, content: [] };
      return name === "exec_command" || name === "write_stdin" ? modelMcpResponse(context, recorded) : recorded;
    });
  }
  return server;
}
