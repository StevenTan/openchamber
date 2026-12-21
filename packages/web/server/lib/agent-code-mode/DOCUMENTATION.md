# OpenChamber Code Mode

## Ownership

The authenticated `/api/openchamber/code-mode/mcp` service owns the `execute`
tool. Its `openchamber` MCP registration also exposes the shared memory,
knowledge, usage and notification tools with their existing names.
Page rendering, image generation and secrets have direct MCP entries named
`openchamber_render`, `openchamber_image` and `openchamber_secret`, with dedicated
chat cards. The managed adapter supplies original call ids, answer metadata and
chat-reply cancellation.

`execution.ts` runs JavaScript with the official `@opencode/codemode` confined
interpreter. Command, file, browser, asynchronous question and control tools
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

- The MCP `execute` description supplies JavaScript usage and the available
  `tools` paths. Direct tool definitions supply descriptions and argument schemas
  for both direct and script calls. Namespace diagnostics refer to the runtime catalog. The script's
  local `tools` object contains only registered namespaces; `search` is undefined.
- Shared command, file, browser, asynchronous question and control tools support
  direct and script calls with identical arguments and permission checks.
  Managed requests expose `openchamber_execute` as their script entry.
  Session control, schedules and terminal reads use `tools.openchamber.control`,
  `tools.openchamber.schedule` and `tools.openchamber.terminal`.
- Script calls accept Antigravity's top-level `toolSummary` wrapper field. The
  MCP bridge forwards only business arguments for service validation and execution.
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
  The outer `execute` result sends `ok`, `head`, `tail`, `omitted_bytes`,
  `truncated` and `output_file` to the model. The text budget defaults to
  4096 approximate tokens and caps at 8192 (four UTF-8 bytes per token).
  The host archives the complete JSON result.
  Without a host archive the service saves oversized results under the workspace's
  `.openchamber/tool-output/`. Images are independent of the text budget.
- MCP progress notifications and final metadata carry `completedTools`. Each
  service records its own activity, and fetch progress updates one fetch activity.
  The session database keeps child inputs and at most 64 KiB of text per
  result or error, including a gap marker between the UTF-8 head and tail.
  Fetch records omit request and response headers. This budget applies only
  to history. JavaScript receives the requested result before clipping.
  Only the outer script and its result get input and output archive files.
  Return any intermediate data that must remain available in full.
- Scripted file changes use the original outer call identity and the same
  before/after snapshot capture as direct calls. The backend adapter supplies
  the turn's net change reference for transcript rendering.
- Managed Web and Electron servers install the adapter. Hosted and Capacitor
  clients use their connected server. External OpenCode and VS Code own their
  plugin configuration.

## Skill policy

Managed agents use the shared host skill discovery. Context, compaction and
transient generation list file-backed skills with absolute paths, preserving
permissions and automatic-invocation settings. Models read skills through shell
commands. The native skill tool stays outside the model tool list. Explicit user
skill attachments remain user-provided context.

## Decisions

### Why execution guidance lists paths

Direct tools own their descriptions and parameter schemas. Code Mode lists only
callable JavaScript paths, so discovery does not repeat those definitions inside
the execution tool. Explicit paths disambiguate namespaces containing underscores
and backend-prefixed direct names. The execution service owns this path list for
all backends; adapters supply host identity and presentation metadata.

### Why tools use in-memory MCP connections

Official SDK transports reuse each service's validation, permission checks and
structured results without additional listeners or separate leaf implementations.
The external Code Mode connection uses SSE responses to deliver live progress.
