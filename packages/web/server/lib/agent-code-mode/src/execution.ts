import { CodeMode, type Extension, Tool } from "../dist/codemode/src/index.js";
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

const toolBindings = {
  search: false,
  aliases: {
    exec_command: "openchamber_commands.exec_command",
    write_stdin: "openchamber_commands.write_stdin",
  },
  globals: {
    store: { tool: "openchamber_commands.store", parameters: ["key", "value", "description"] },
    load: { tool: "openchamber_commands.load", parameters: ["key"], result: "value" },
    listStores: { tool: "openchamber_commands.list_stores", parameters: [], result: "stores" },
    deleteStore: { tool: "openchamber_commands.delete_store", parameters: ["key"], result: "deleted" },
  },
};

function scriptDiagnostic(error: CodeMode.Diagnostic, code: string, calls: Map<string, string>): CodeMode.Diagnostic {
  const suggestions = error.kind === "UnknownTool"
    ? ["Check ALL_TOOLS for the exact JavaScript path and inputSchema."]
    : [...error.suggestions ?? []];
  const diagnostic = { ...error, suggestions };
  if (calls.size) suggestions.push(`Calls in start order: ${[...calls.values()].join("; ")}. Check effects before retrying.`);
  if (!error.location) return diagnostic;
  const { line, column } = error.location;
  const source = code.split(/\r\n|[\r\n\u2028\u2029]/)[line - 1] ?? "";
  const index = column - 1;
  const before = source.slice(Math.max(0, index - 80), index);
  const after = source.slice(index, index + 80);
  diagnostic.message += `\n${index > 80 ? "…" : ""}${before}⟦^⟧${after}${source.length > index + 80 ? "…" : ""}`;
  return diagnostic;
}

function toolOutcome(name: string, result: { status: "success"; value: unknown } | { status: "failure" | "interrupted" }) {
  if (result.status !== "success") return result.status === "failure" ? "failed" : "interrupted";
  const { value } = result;
  if (Predicate.isObject(value)) {
    if ("ok" in value && value.ok === false) return "failed";
    if (name === "openchamber_commands.exec_command" || name === "openchamber_commands.write_stdin") {
      if ("status" in value && value.status === "running" && "session_id" in value) return `running session_id=${value.session_id}`;
      if ("signal" in value && value.signal) return `signal=${value.signal}`;
      if ("exit_code" in value && Predicate.isNumber(value.exit_code)) return `exit_code=${value.exit_code}`;
    }
  }
  return "completed";
}

type Progress = (update: { completedTools: number; fetchCall?: ScriptCall }, text?: string) => Effect.Effect<void>;

export function scriptRuntime(tools: readonly ScriptTool[], progress: Progress, extensions: readonly Extension.Extension[] = []) {
  return { execute: (code: string) => Effect.suspend(() => runScript(code, tools, progress, extensions)) };
}

function runScript(code: string, tools: readonly ScriptTool[], progress: Progress, extensions: readonly Extension.Extension[]) {
  let completedTools = 0;
  let nextFetch = 0;
  const files: Array<{ type: "file"; uri: string; mime: string }> = [];
  const networkCalls = new WeakMap<object, ScriptCall>();
  const calls = new Map<string, string>();
  const runtime = CodeMode.make({ extensions, toolBindings, explicitReturn: true, hooks: {
    "tool.before": call => Effect.sync(() => { calls.set(call.key, `${call.name} pending`); }),
    "tool.after": (call, result) => Effect.sync(() => {
      calls.set(call.key, `${call.name} ${toolOutcome(call.name, result)}`);
    }),
    "extension.before": call => Effect.gen(function* () {
      if (call.name !== "fetch") return;
      const row: ScriptCall = { id: String(nextFetch++), tool: "fetch", input: display(call.args), status: "running", time: { start: Date.now() } };
      networkCalls.set(call, row);
      calls.set(row.id, "fetch pending");
      yield* progress({ completedTools, fetchCall: row });
    }),
    "extension.after": (call, result) => Effect.gen(function* () {
      const row = networkCalls.get(call);
      if (!row) return;
      row.status = result.status === "success" ? "completed" : "error";
      calls.set(row.id, `fetch ${toolOutcome("fetch", result)}`);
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
  return runtime.execute(code, { ALL_TOOLS: catalog }).pipe(Effect.map(result => ({
    result: result.ok ? result : { ...result, error: scriptDiagnostic(result.error, code, calls) },
    completedTools, files,
  })));
}

export function scriptOutput(result: CodeMode.Result) {
  const output = result.ok ? Predicate.isString(result.value) ? result.value : JSON.stringify(result.value)
    : [`[${result.error.kind}] ${result.error.message}`, ...result.error.suggestions ?? []].join("\n");
  const warnings = result.ok && result.warnings?.length ? `Warnings:\n${result.warnings.map(item => `- [${item.kind}] ${item.message}`).join("\n")}` : undefined;
  const logs = result.logs?.length ? `Logs:\n${result.logs.join("\n")}` : undefined;
  const notes = [warnings, logs].filter(Boolean).join("\n\n");
  return { text: [output, notes].filter(Boolean).join("\n\n"), value: result.ok ? result.value : undefined, notes };
}
