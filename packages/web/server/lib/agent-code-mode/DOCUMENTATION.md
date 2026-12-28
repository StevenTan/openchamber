# OpenChamber Code Mode

## Ownership

The authenticated `/api/openchamber/code-mode/mcp` service owns the `execute`
tool. Its `openchamber` MCP registration also exposes the shared memory,
knowledge, usage and notification tools with their existing names.
Page rendering, image generation and secrets have direct MCP entries named
`openchamber_render`, `openchamber_image` and `openchamber_secret`, with dedicated
chat cards. The managed adapter supplies original call ids, answer metadata and
chat-reply cancellation.

`execution.ts` runs the submitted JavaScript unchanged in the confined interpreter
built from `vendor/opencode/packages/codemode`. For both backends, OpenChamber
disables built-in search and requires an explicit `return` for a result. Command
aliases and session helpers bind to the permission-filtered tools. They share
the canonical tools' call budget, hooks and activity records.
Command, file, browser, asynchronous question and control tools
connect through official SDK in-memory MCP transports to their existing server
factories. Those services own argument validation, execution and permissions.
Backend-specific tools and externally configured MCP servers keep direct entries.

The managed OpenCode adapter configures MCP discovery and supplies original
session, message and call identity outside model arguments. It forwards live
progress, structured results and images. File MCP calls capture their changes
through the host's shared turn-diffs runtime.
The adapter applies this identity contract to direct calls across all shared MCP
services. Script child calls retain the message identity and receive independent
part IDs. The host marks each child activity with `codeModeParent`, the
outer call ID. This includes both service calls and fetch requests.

The fetch extension adapts the upstream OpenCode implementation under this
module's MIT license. The script's Effect scope aborts the HTTP request when the
script is cancelled, including while reading a response body. Skill filtering uses the
[OpenCode v2.3.2 wildcard matcher](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/core/src/util/wildcard.ts).

## Invariants

- Managed models use `openchamber_execute` for commands, file operations,
  browser actions and all `tools.openchamber.control` actions. Questions,
  schedules and terminal reads also have direct entries.
- `tools.exec_command` and `tools.write_stdin` alias their
  `tools.openchamber_commands` counterparts. `await store(key, value, description?)`
  and `await load(key)` share JSON across scripts in a session, including
  after a server restart. Each value can occupy up to 1 MiB of UTF-8 JSON.
  Writes above the 16 MiB session budget evict least recently used keys.
  Keep secrets out of stored values. The sandbox
  disables `eval`. A missing key
  yields `undefined`, distinct from a saved `null`. `await listStores()` returns
  all key metadata in most-recent-use order. `await deleteStore(key)` returns
  whether the key existed. The two helpers use the load and store permissions
  respectively and add no direct model tools. Return the data
  needed by the model. Prefer one shell for related quick checks. Run independent
  tasks concurrently when slow or when each exit code matters. Await dependencies
  in order.
- OpenCode and Antigravity share the optional `summary` argument on the outer
  `execute` call. The model describes the script's purpose in the user's
  language. The activity row reads the recorded input. Only `code` runs in
  JavaScript. The MCP bridge strips Antigravity's `toolSummary` wrapper from
  nested calls before service validation and execution.
- Whole-tool permission denies filter the script inventory on every invocation.
  Individual MCP services own resource-specific approvals and validation.
  OpenCode-specific native tools remain direct. Rendering, image generation and secrets
  are excluded from the script catalog and execution inventory.
- The interpreter accesses processes and files through tools. `fetch` retains
  response methods, webfetch approval and redirect deny rules. Await calls whose
  completion matters; pending calls stop when the script ends. Independent calls
  support `Promise.allSettled`.
- Inside the script, commands return their selected text in `output`.
  Only an explicit inner `max_output_tokens` clips it to a token budget.
  The outer `execute` result includes `ok`, `omitted_bytes`, `truncated` and
  `output_file`. The model receives a successful return in `value` with its
  JSON type intact. Optional `notes` carry warnings and logs. The shared
  [model preview budget](../agent-command/DOCUMENTATION.md) includes the
  serialized fields, notes and escape sequences. Shortened JSON keeps inline
  omission markers in `value`.
  `omitted_bytes` is the net byte reduction including markers. Errors, clipped
  plain text and structures too large for even a shortened preview use UTF-8
  `head` and `tail` instead. The host archives the complete JSON result.
  Without a host archive the service saves oversized results under the workspace's
  `.openchamber/tool-output/`. Images are independent of the text budget.
- Failed scripts identify the interpreter diagnostic kind. Locations refer to
  the submitted JavaScript. The service marks the interpreter's line and column
  in a short source excerpt. Tool errors keep their own messages
  and file coordinates. Calls appear in start order with their observed outcomes,
  including exit codes and running command session IDs. Earlier effects survive
  script failure. The service never replays a script automatically.
- MCP progress notifications and final metadata carry `completedTools`. Each
  service records its own activity, and fetch progress updates one fetch activity.
  The session database keeps child inputs and at most 64 KiB of text per
  result or error, including a gap marker between the UTF-8 head and tail.
  Fetch records omit request and response headers. This budget applies only
  to history. JavaScript receives the requested result before clipping.
  Only the outer script and its result get input and output archive files.
  Compaction and detailed history attach failed and running child calls to
  the script as `childIssues`. Use `session.messages` with `finalOnly: false`
  and `includeNestedTools: true` to read individual child calls.
  Return any intermediate data that must remain available in full.
- Scripted file changes use the original outer call identity and the same
  before/after snapshot capture as direct calls. The backend adapter supplies
  the turn's net change reference for transcript rendering.
- Managed Web and Electron servers install the adapter. Hosted and Capacitor
  clients use their connected server. External OpenCode and VS Code own their
  plugin configuration.

## Skill policy

Managed agents use the [shared catalog](../agent-backends/DOCUMENTATION.md)
with absolute roots and explicit paths for exceptions. The bundled CLI owns
the skill baseline and chronological updates. The plugin replaces only legacy
`core/skill-guidance` instructions from CLIs without that source. Models read skills through shell
commands. The native skill tool stays outside the model tool list. Explicit user
skill attachments remain user-provided context.

## Decisions

### Why track calls through interpreter hooks

The interpreter lists admitted calls even when they fail or get interrupted.
The hooks distinguish their outcomes without storing arguments or outputs again.

### Why the model receives typed values

Putting serialized objects in a text field escapes every quote and backslash
again. The MCP text block serializes the typed envelope once. A script that
returns JSON text still gets a string, preserving its formatting and number
literals. Only oversized strings are inspected for structure when shortening.

### Why shorten JSON fields before dropping items

One script can return many independent commands. Clipping the entire result
can hide a failed command in the middle. Both the recorded preview and the
shorter Antigravity transport preview first trim long strings within each
item, then limit arrays, object keys and nesting depth as needed. Each
preview uses the original result so omission counts stay accurate. Parsed
command output retains the original digits of large IDs and decimals.

### How scripts discover tool arguments

The execution service builds its JavaScript catalog from the registered MCP
services. The catalog lives on the `code` input because OpenCode's Claude
Agent provider limits top-level tool descriptions to 2048 characters.
Command and file signatures use TypeScript notation generated from the MCP
schemas. Field comments carry descriptions, defaults and limits, omitting
JavaScript's implicit safe integer bounds. Commands
share `CommandResult`, and session storage uses the recursive `Json` type.
An undeclared result appears as `unknown`. Scripts still run as JavaScript.
Browser tools and
`tools.openchamber.control` list their paths, purposes and available actions.
This keeps the eager definition small enough for Antigravity to include
`execute` alongside the other managed MCP tools. Paths with direct tools
reuse the visible definitions.

Each script receives `ALL_TOOLS` from the same permission-filtered inventory
as its callable paths. Entries contain `name` (the full JavaScript path),
`description`, `inputSchema` and `outputSchema`. For example,
`return ALL_TOOLS.find(t => t.name === "tools.openchamber.control").inputSchema`
returns the shared schema for session reads and mutations. Looking up a
definition does not invoke the underlying service or count as a child call.

### Why tools use in-memory MCP connections

Official SDK transports reuse each service's validation, permission checks and
structured results without additional listeners or separate leaf implementations.
The external Code Mode connection uses SSE responses to deliver live progress.
