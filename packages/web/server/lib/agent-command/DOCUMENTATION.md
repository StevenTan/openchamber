# Agent command tools

## Ownership

This module owns session-scoped command processes, their output buffers, the
command MCP service, session memory, sleep timers, and the `openchamber-command-tool` policy plugin source. OpenCode's adapter in
`../opencode/agent-tool-plugin.ts` materializes that plugin. `exec_command` starts a process;
`write_stdin` waits on it, reads new output, and sends pipe or raw PTY input.
The service also provides `clock_sleep`, `store` and `load`. Their state lives
in the OpenChamber server, scoped to the calling application session.
The neighbouring `terminal` module owns the user's visible terminals and the
shared PTY provider and process-tree shutdown implementation.

The agent-tool runtime supplies same-machine callback authentication and the
managed-child environment. OpenCode's native MCP client discovers and invokes
the command tools. The plugin configures the `openchamber_commands` MCP server
and supplies command activity metadata. The service checks command and terminal
input permissions through the shared permission runtime. The managed config registers
this plugin for Web and Electron. Hosted and Capacitor mobile clients use those server-side processes.
External OpenCode and VS Code lifecycles receive no plugin injection.

## Invariants

- Each command belongs to the application session that started it. Other sessions
  cannot read its output or send input through its handle.
- `contracts.ts` supplies the MCP tool descriptions and input/output schemas.
  Managed models call these tools through the Code Mode JavaScript catalog.
  Backend integration resolves the authoritative calling session from MCP metadata,
  outside model arguments, through the shared `ResolveMcpContext` contract.
  OpenCode's adapter decodes `ai.opencode/sessionID`.
- `/api/openchamber/command-tool/mcp` uses Streamable HTTP and the existing
  same-machine bearer authentication. MCP connection IDs belong to the protocol;
  command ownership uses the application session ID across connections. The SDK
  routes cancellation notifications to the active call. Connection termination
  preserves processes whose launch has already returned a running handle.
- `yield_time_ms` collects output until the deadline or process completion;
  individual output chunks do not end a wait. A running command remains available through
  its `session_id`. Completion closes native handles and retains output for
  inspection. Each owner retains up to 100 completed commands.
- Command startup defaults to 10000 ms and clamps to 250-30000 ms, with a
  10000 ms minimum on Windows. Non-empty writes default to 250 ms and clamp to
  250-30000 ms. Empty waits default to 5000 ms and clamp to 5000-1200000 ms.
  A pipe EOF continuation uses the write window even when its text is empty.
- Output uses Desktop Commander's line buffer and pagination. The buffer retains
  up to 50 Mi characters per command, with lines split at 1 Mi characters.
  Output text reassembles split lines without adding newline characters.
- Model previews default to 4096 estimated tokens and cap requests at 8192.
  The payload also has a ceiling of four UTF-8 bytes per requested token.
  The serialized estimate includes the JSON envelope, with a 128-token floor
  for small requests so metadata can accompany even a zero-byte excerpt.
  `head` holds a complete read when it fits. Otherwise `head` and `tail`
  retain both ends on character boundaries. `omitted_bytes` measures the gap
  within this read. `truncated` also covers pagination and buffer eviction.
  `output_file` is null if the archive is unavailable.
- Code Mode's in-memory command server shares handles and permissions with
  direct calls. JavaScript receives the selected text in `output` without a
  default token limit or model cap. Supplying `max_output_tokens` limits that inner call
  and marks the gap inline. Script calls keep up to 64 KiB per read in
  session history. A direct wait on a script-started process archives
  the selected read before applying the model preview budget.
- For directly started commands the host streams stdout and stderr into one private `output_file` before
  line splitting, eviction or token limits. Every continuation references
  that command log and records its byte count at the time of the call.
  Reading another page does not append to it.
- Default reads advance the line cursor. An unfinished line is returned again
  when it changes. `offset` and `length` inspect retained lines; negative offsets
  count from the end. `read_from` and `total_lines` describe the retained buffer.
- Each continuation waits independently. Input and cancellation reach the
  process while another continuation is waiting.
- Commands use writable stdin and separate output pipes by default. `tty: true` allocates
  a PTY with verbatim input and a shared standard-output/error terminal stream.
  Empty input only waits unless `close_stdin` is true. Pipe input can combine
  the final text and EOF in one continuation. `close_stdin` is pipe-only; PTYs
  receive terminal control characters through `chars`. Ctrl+C interrupts either
  mode. Cancelling an input write stops its wait; bytes already queued remain
  admitted to the process. Write errors are returned to the invoking tool.
- A pipe command owns its POSIX process group. On command exit, remaining jobs
  in that group terminate before the session completes. Tasks that explicitly
  detach from the group have their own lifecycle.
- The MCP service checks shared shell permissions before launching commands and
  sending terminal input. Launch permissions use OpenCode's portable shell
  scanner and directory analysis, vendored with its MIT notice in `vendor`.
  `shell` selects the binary for both permission analysis and process creation;
  omitting it uses the user's default shell. Selecting a different executable
  requires its own shell permission, expressed as a quoted executable, in addition
  to the permissions for the command text.
  An external working directory requires its directory permission. Ctrl+C
  interrupts the existing command without launching another.
- Cancelling a launch terminates that launch's process. Cancelling a continuation
  stops its wait. Session deletion and server shutdown terminate owned processes;
  shutdown also waits for pending launches to finish cleanup. Plugin refresh
  preserves command handles.
- `clock_sleep` accepts integer durations from 1 millisecond to 12 hours and
  reports elapsed time. A sleep registers for wake-up before querying the
  session's durable inbox. Existing queued input and subsequent inbox-enqueued
  events end it early. Tool cancellation, session deletion and server shutdown reject pending sleeps,
  clear timers and cancel outstanding inbox queries. Inbox-query and event-stream
  failures surface as tool errors. Results contain `duration_ms`,
  `wall_time_seconds` and `interrupted`; the registered executor also records these
  fields as activity metadata.
- `store({ key, value, description? })` replaces a JSON snapshot and its optional
  note and returns `{ key }`. `load({ key })` returns a copy in `{ value }`,
  or `{}` for a missing key. A successful read captures the note in MCP
  `_meta.storeDescription` for the activity row so later changes to the key
  cannot relabel past reads. The script transport also offers `list_stores` and
  `delete_store`. Saving or successfully reading a key moves it to the front of
  the list. Each entry reports its key, optional description and UTF-8 byte size
  of the serialized JSON value. Values over 1 MiB are rejected without
  replacing the previous value or changing its position. Each session holds
  up to 16 MiB of values with no key count limit. A write that exceeds this
  budget evicts the least recently used keys in the same transaction until
  the remaining values fit. Listing keys leaves their order unchanged.
  The conversation index stores the JSON, key
  metadata and access order across server restarts. Deleting a key or its
  session removes the corresponding entries. Full forks copy values, descriptions and LRU
  order into an independent store. A fork before a message starts empty
  because the current store has no per-message versions. Its first input
  warns the model that earlier store listings do not apply.

Command tools expose their result object in MCP `structuredContent` alongside
display text. OpenCode's native MCP tool executor preserves that object in tool
output. The registered executor records command status and handles for direct and scripted
activity.

## Decisions

### Why the server owns processes

The server already packages the native PTY dependencies. OpenCode invokes the
authenticated MCP service with its native client, so its policy plugin needs no
native dependency or MCP client bundle.

### Why estimate the serialized result

Code, numeric lists and JSON escapes can consume more tokens than a fixed
byte ratio predicts. Direct command previews and Code Mode share a local
estimate calibrated against o200k_base on archived tool results. The estimate
counts runs of letters, digits, spaces and punctuation plus non-ASCII text.
The separate transport limit applies to actual serialized bytes.

### Source ownership

`src/terminal-manager.ts` and `src/process-detection.ts` are copied and adapted from
Desktop Commander's MIT-licensed `src/terminal-manager.ts` and
`src/utils/process-detection.ts`. Their copyright and permission notice are
in `LICENSE`. `src/process.ts` owns pipe creation and adapts interactive process
creation to OpenChamber's PTY provider; `src/runtime.ts` and `src/plugin.ts` own the authenticated OpenCode
integration. `src/vendor/shell-permissions.ts` retains OpenCode's TypeScript
scanner and permission parser with its license in `vendor/LICENSE`.
`src/output.ts` adapts Codex's token-budget truncation from
`codex-rs/utils/string/src/truncate.rs`, under Apache-2.0 in `vendor/codex-LICENSE`.

### Authoritative pending input

Admitted user input wakes active `exec_command` and `write_stdin` waits in
that session. The caller receives the available output and can resume a
running process by its session ID. A queued message does not wake a wait
when it appears in the transcript.

The server queries OpenCode's session inbox for each sleep and consumes durable
normalized user-message events from the shared event hub for active waits.
Native conversation deletion uses this same hub to release commands and memory.
The command runtime belongs to the host; preparing an OpenCode child environment
leaves other conversations' commands and memory alive.
Reading current queue state handles delivery and cancellation without a second
queue projection. An event-stream disconnect rejects pending sleeps; a connection
event prepares the clock for subsequent calls.

### Pipe completion

Process exit and pipe closure are separate events: descendants can keep inherited
pipes open. After the command exits, output drains for up to 50 milliseconds;
remaining pipe handles then close so those descendants cannot hold its completion
open indefinitely. Running commands retain their pipes throughout execution.

### Build boundary

TypeScript in `src` is the maintained source. `bun run build:server` in
`packages/web` checks it with strict types, then emits JavaScript into `dist`.
The server imports the compiled runtime; generated files are ignored by Git.
The separate emit configuration skips duplicate checking after the strict pass.

Web builds, package preparation, tests and development startup compile this
module. The development server runs a TypeScript watcher beside its JavaScript
watcher. Electron's web-assets build uses the same compilation step, so packaged
Node runtimes load JavaScript from the workspace package.
