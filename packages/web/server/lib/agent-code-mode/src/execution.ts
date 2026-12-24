import { CodeMode, Extension, Tool } from "@opencode/codemode";
import { Effect, Predicate, Schema } from "effect";
import { display, fetchBodies } from "./fetch.js";

export interface ScriptTool {
  id: string;
  path: string;
  description: string;
  input: Tool.SchemaType;
  output: Tool.SchemaType;
  execute(input: Schema.Json): Effect.Effect<{
    value: Schema.Json;
    files?: Array<{ type: "file"; uri: string; mime: string }>;
  }, unknown>;
}
export interface ScriptCall {
  id: string;
  tool: string;
  input: Schema.Json;
  status: "running" | "completed" | "error";
  time: { start: number; end?: number };
}

export function scriptRuntime(tools: readonly ScriptTool[], progress: (update: { completedTools: number; fetchCall?: ScriptCall }, text?: string) => Effect.Effect<void>, extensions: readonly Extension.Extension[] = []) {
  let completedTools = 0;
  let nextFetch = 0;
  const files: Array<{ type: "file"; uri: string; mime: string }> = [];
  const networkCalls = new WeakMap<object, ScriptCall>();
  const runtime = CodeMode.make({ extensions, hooks: {
    "extension.before": call => Effect.gen(function* () {
      if (call.name !== "fetch") return;
      const row: ScriptCall = { id: String(nextFetch++), tool: "fetch", input: display(call.args), status: "running", time: { start: Date.now() } };
      networkCalls.set(call, row);
      yield* progress({ completedTools, fetchCall: row });
    }),
    "extension.after": (call, result) => Effect.gen(function* () {
      const row = networkCalls.get(call);
      if (!row) return;
      row.status = result.status === "success" ? "completed" : "error";
      row.time.end = Date.now();
      const text = result.status === "failure" ? String(result.error)
        : result.status === "interrupted" ? "Fetch interrupted"
        : Predicate.isObject(result.value) ? fetchBodies.get(result.value)?.() : undefined;
      yield* progress({ completedTools: ++completedTools, fetchCall: row }, text);
    }),
  }, tools: Object.fromEntries(tools.map(tool => [tool.path, Tool.make({
    description: tool.description, input: tool.input, output: tool.output,
    execute: input => Effect.gen(function* () {
      const args = yield* Schema.decodeUnknownEffect(Schema.Json)(input);
      return yield* tool.execute(args).pipe(
        Effect.tap(result => Effect.sync(() => {
          files.push(...result.files ?? []);
        })),
        Effect.map(result => result.value),
        Effect.onExit(() => progress({ completedTools: ++completedTools })),
      );
    }),
  })])) });
  const catalog = Schema.decodeUnknownSync(Schema.Json)(tools.map(tool => ({
    name: `tools.${tool.path}`, description: tool.description, inputSchema: tool.input, outputSchema: tool.output,
  })));
  const namespaces = [...new Set(tools.map(tool => tool.path.split(".")[0]))];
  const bindings = namespaces.map(name => `[${JSON.stringify(name)}]: tools[${JSON.stringify(name)}]`);
  for (const name of ["exec_command", "write_stdin"]) {
    if (tools.some(tool => tool.path === `openchamber_commands.${name}`)) bindings.push(`${name}: tools.openchamber_commands.${name}`);
  }
  return { execute: (code: string) => runtime.execute(`return await (async (tools, search) => {
    const store = (key, value, description) => tools.openchamber_commands.store(description === undefined ? {key, value} : {key, value, description});
    const load = async key => (await tools.openchamber_commands.load({key})).value;
    const listStores = async () => (await tools.openchamber_commands.list_stores({})).stores;
    const deleteStore = async key => (await tools.openchamber_commands.delete_store({key})).deleted;
    return await (async () => {\n${code}\n})();
  })({${bindings.join(",")}}, undefined);`, { ALL_TOOLS: catalog }).pipe(Effect.map(result => ({
    result: !result.ok && result.error.kind === "UnknownTool" ? {
      ...result, error: { ...result.error, suggestions: ["Check ALL_TOOLS for the exact JavaScript path and inputSchema."] },
    } : result,
    completedTools, files,
  }))) };
}

export function scriptOutput(result: CodeMode.Result) {
  const output = result.ok ? Predicate.isString(result.value) ? result.value : JSON.stringify(result.value)
    : [result.error.message, ...result.error.suggestions ?? []].join("\n");
  const warnings = result.ok && result.warnings?.length ? `Warnings:\n${result.warnings.map(item => `- [${item.kind}] ${item.message}`).join("\n")}` : undefined;
  const logs = result.logs?.length ? `Logs:\n${result.logs.join("\n")}` : undefined;
  const notes = [warnings, logs].filter(Boolean).join("\n\n");
  return { text: [output, notes].filter(Boolean).join("\n\n"), value: result.ok ? result.value : undefined, notes };
}
