import { z } from "zod";

import { AGENT_MCP_SERVERS } from "../../agent-tool/catalog.js";
import type { ToolOutput } from "../../agent-tool/output.js";
import { MAX_MODEL_OUTPUT_TOKENS, MODEL_OUTPUT_TOKENS } from "./output.js";
import { MAX_EMPTY_WAIT_MS } from "./wait.js";

export const COMMAND_MCP_SERVER = AGENT_MCP_SERVERS.commands.name;

const waitTime = (value: number) =>
  z.number().int().min(0).default(value);
const outputLimit = z.number().int().min(0).optional();
const modelOutputLimit = outputLimit.describe(
  `Estimated result tokens including JSON (default ${MODEL_OUTPUT_TOKENS}, maximum ${MAX_MODEL_OUTPUT_TOKENS}). Read head and tail, omitted_bytes counts the gap. See output_file for the full log.`,
);
const scriptOutputLimit = outputLimit.describe("Optional .output cap (4 UTF-8 bytes/token). Default unlimited, no separate log.");
export const commandInput = z
  .object({
    cmd: z.string().min(1),
    workdir: z.string().optional().describe("Defaults to the session directory."),
    yield_time_ms: waitTime(10000).describe(
      "Wait for exit (250-30000 ms, Windows minimum 10000). New user input ends the wait early without stopping the process.",
    ),
    max_output_tokens: modelOutputLimit,
    login: z.boolean().default(true).describe("Use a login shell when supported."),
    tty: z
      .boolean()
      .default(false)
      .describe("With pipes, write_stdin can supply input and EOF."),
    shell: z.string().min(1).optional().describe("Defaults to the user's shell."),
  })
  .strict();
export const stdinInput = z
  .object({
    session_id: z.string().min(1).describe("From exec_command."),
    chars: z
      .string()
      .default("")
      .describe(
        "Verbatim input. Include newline to submit a line. Ctrl+C (U+0003) interrupts pipes or PTY.",
      ),
    close_stdin: z.boolean().default(false).describe("Pipes only. Send EOF after chars or alone. Use terminal controls for PTY."),
    yield_time_ms: z.number().int().min(0).optional().describe(
      `Wait for exit or new user input, ignoring output chunks. Writes/EOF 250-30000 ms, empty waits 5000-${MAX_EMPTY_WAIT_MS} ms. Defaults to each minimum. Nonzero offsets read immediately.`,
    ),
    max_output_tokens: modelOutputLimit,
    offset: z
      .number()
      .int()
      .optional()
      .describe(
        "Retained lines. Omit or 0 to continue, positive absolute, negative from end.",
      ),
    length: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Line limit. Omit for all available lines."),
  })
  .strict();

const commandState = z.object({
  status: z.enum(["running", "completed"]),
  session_id: z.string(),
  truncated: z.boolean(),
  read_from: z.number(),
  total_lines: z.number(),
  exit_code: z.number().nullable().optional(),
  signal: z.union([z.number(), z.string()]).optional(),
});

export const commandOutput = commandState.extend({
  head: z.string(),
  tail: z.string(),
  omitted_bytes: z.number(),
  output_file: z.string().nullable(),
});

export const scriptCommandOutput = commandState.extend({
  output: z.string(),
  output_file: z.string().optional(),
});

export const commandTools = {
  exec_command: {
    description: "Run a shell command with pipes. Set tty: true at launch for a terminal. If status is running, continue with write_stdin using session_id.",
    input: commandInput,
    scriptInput: commandInput.extend({ max_output_tokens: scriptOutputLimit }),
    output: commandOutput,
  },
  write_stdin: {
    description: "Send input or wait with empty chars and no EOF. The session mode is fixed at launch. Read retained output even after completion.",
    input: stdinInput,
    scriptInput: stdinInput.extend({ max_output_tokens: scriptOutputLimit }),
    output: commandOutput,
  },
  clock_sleep: {
    description: "Pause execution for a specified duration. Pending input or new input in this session ends the sleep early. Returns elapsed wall-clock time and whether input interrupted the sleep.",
    input: z.object({ duration_ms: z.number().int().min(1).max(43200000).describe("How long to sleep in milliseconds.") }).strict(),
    output: z.object({ duration_ms: z.number(), wall_time_seconds: z.number(), interrupted: z.boolean() }),
  },
  store: {
    description: "Save or replace local JSON (1 MiB max, UTF-8). Above 16 MiB per session, least recently used keys are evicted. Omit secrets. Await before loading.",
    input: z.object({ key: z.string(), value: z.json(), description: z.string().optional() }).strict(),
    output: z.object({ key: z.string() }),
  },
  load: {
    description: "Read a copy from this session. Missing keys return {}. Call store to save edits.",
    input: z.object({ key: z.string() }).strict(),
    output: z.object({ value: z.json().optional() }),
  },
  list_stores: {
    description: "List this session's keys, optional descriptions and JSON byte sizes, most recently saved or loaded first.",
    input: z.object({}).strict(),
    output: z.object({ stores: z.array(z.object({ key: z.string(), description: z.string().optional(), bytes: z.number().int() })) }),
  },
  delete_store: {
    description: "Remove one key from this session. Returns deleted=false if absent.",
    input: z.object({ key: z.string() }).strict(),
    output: z.object({ deleted: z.boolean() }),
  },
};

export type CommandToolName = keyof typeof commandTools;
export type CommandArguments = z.input<typeof commandTools[CommandToolName]["input"]>;
export type CommandResult = z.infer<typeof scriptCommandOutput>;
export type RuntimeResult = CommandResult
  | z.infer<typeof commandTools[Exclude<CommandToolName, "exec_command" | "write_stdin" | "load">]["output"]>
  | (z.infer<typeof commandTools.load.output> & { storeDescription?: string });
export interface CommandToolContext {
  archive?: ToolOutput | undefined;
  sessionID: string;
  signal: AbortSignal;
}
