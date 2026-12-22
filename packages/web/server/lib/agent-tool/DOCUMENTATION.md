# Managed OpenChamber Agent Tool

## Purpose

This module owns shared MCP services and their tool catalog. The host injects
calling identity, session-directory resolution, pending-input reads and permissions.
`configureTools()` selects the catalog independently of backend plugin files.
MCP activity records belong to the host conversation runtime for both backends.
Tool start fixes the owning assistant message; completion updates that same part
with its result, metadata and image attachments. Native history imports preserve
these host-owned parts.
For direct calls and the outer Code Mode script, the host archives complete
arguments in `.input.json` and text in
`.output.txt` under the shared [conversation archive](../agent-backends/DOCUMENTATION.md).
Script children keep their input and up to 64 KiB of result text in the
session database. A direct wait on a directly started command has its own
input and refers to the original command's growing log. `state.metadata.toolOutput` holds the absolute `output_file`
and `output_bytes`, its UTF-8 byte count at the time of that call. Read the file with `head` and `tail` on
demand. An earlier snapshot ends at its recorded byte count. Older metadata
with a path and inline preview remains readable. Files contain command streams, structured Code
Mode results as JSON, or the other tools' text blocks joined by newlines.
Inline images remain in attachments and receive their own archive files. An archive write failure leaves the tool result
intact without a file reference.

The OpenCode adapter in `../opencode/managed-agent-tools.ts` supplies those host
dependencies; `../opencode/agent-tool-plugin.ts` writes its policy plugins.
Session control and browser operations are independently enabled:

- `tools.openchamber.control` in Code Mode — projects, sessions, worktrees, and showing a file to the
  user (`file.open`). Enabled while the persisted `agentControlToolEnabled`
  setting is not `false`.
- `openchamber_schedule` — the `schedule.*` actions of the same control
  service, for scheduled tasks. Enabled while `agentScheduleToolEnabled` is not
  `false`. It used to be part of `openchamber`; reading settings sets it to
  `false` once for someone who had switched the control tool off
  (`settings-runtime.js`), so the split hands nobody a tool they turned off.
  Like the control tool, a stale plugin is not refused: the CLI runs the same
  actions, so the service cannot tell an agent call from a CLI one.
- `tools.browser.panel` and the page tools use Code Mode.
  Enabled while `agentWebToolEnabled` is not `false`. The plugin configures
  the `browser` MCP server and retains the `openchamber_web` permission.
  Their session, page execution and cancellation contract is owned by
  `../browser-control/DOCUMENTATION.md`.
- `tools.file.write`, `tools.file.edit`, `tools.file.patch` and `tools.file.view_image` use the shared
  file MCP service. The service owns file permission checks and records activity
  metadata. Execution and image attachments are described in `../agent-file/DOCUMENTATION.md`.
- `openchamber_notify` — `notify.send`, a notification to the user through
  `lib/notifications/emit-route.js` (same limits and rate window as
  `POST /api/notifications/emit`). Off by default: enabled only while
  `agentNotifyToolEnabled` is `true`, and the control service refuses the
  action when the setting is off, so a stale plugin cannot keep paging.
- `openchamber_knowledge` — the project's Notes, Todos and Plans, the items of
  the Project knowledge panel (`knowledge.list`, `save`, `delete`, `show`,
  with `kind` naming note, todo or plan; plans are files, so list and save
  give their path and the agent reads and edits them with its own file tools;
  dispatched by
  `../openchamber-control/project-knowledge.js` into
  `../project-context/runtime.js`). On by default: enabled while
  `agentKnowledgeToolEnabled` is not `false`, and the control service refuses
  these actions when it is, so a stale plugin cannot keep writing. Writes are
  attributed to the session OpenCode reported, never to a payload field.
- `openchamber_render` — `render.page`, a self-contained HTML page (`html`,
  `title`) the chat draws inline above the agent's answer, such as a chart or
  table. The host stores the page in the MCP activity record and projects it
  into the conversation. `../openchamber-control/render-page.js`
  checks the input (`html` at most 200,000 characters so the callback
  body stays under its 1 MB limit, `title` at most 120) and the setting.
  On by default: enabled while `agentRenderToolEnabled` is not `false`, and the
  control service refuses the action when it is, so a stale plugin cannot
  keep drawing. The tool description points at UI blocks for tables and
  charts because a model choosing how to show data reads it, and with only a
  page named, a weak model drew HTML for a plain comparison. A question is
  asked with `ui`, which looks the same whatever model writes it, so the
  descriptions send questions there before `html`. When to draw is stated only
  in the line every session carries
  (`../session-knowledge/DOCUMENTATION.md`, *When to draw a page*), along with
  the mockup exception: a mockup of the user's own project takes its look from
  that project's code. The tool description keeps the look rules agents broke
  most (no page background, no outer card, theme variables). How to write the
  page is the `html` input's description: layout, boxes, the theme variables
  the chat injects (`packages/ui/src/components/chat/message/parts/htmlRender.ts`;
  change both together), how a page with its own colors, such as a project
  mockup, keeps clear of them (a color on all its text and a background of its
  own, since the injected base stylesheet colors unset text and the frame is
  transparent), image files by path from anywhere on the machine as
  the image grant route allows. Only complete local paths written literally
  in the HTML are found and inlined before the page runs; the sandbox cannot
  read paths assembled at runtime. The description gives the authoring pattern.
  It also names the temporary directory to save a screenshot in
  (`os.tmpdir()/opencode`) so it stays out of the project. How
  to ask on a page is the `awaitAnswer` input's description; `answerLater`,
  a boolean the MCP service normalizes like `awaitAnswer`, returns at once
  without registering a wait, see
  `../openchamber-control/DOCUMENTATION.md`.
  With `awaitAnswer` the call waits for the user's answer on the page. The
  managed OpenCode adapter sends the call id (`context.id`) in MCP metadata so the server can
  find the waiting call when the chat answers it, and copies the answer into
  the call's metadata (`metadata.openchamber.answer`), so every client shows
  the page as answered. The MCP client uses a 12-hour request timeout and
  forwards cancellation. While the call waits, OpenCode holds any chat message
  for that session until the call returns, so the adapter registers a
  `session.prompt` hook: the user's prompt for the session aborts the
  waiting call, which returns `{ answered: false, reason: "chat" }`, and the
  agent reads the message next. Two kinds of prompt leave the wait running.
  The first is an agent's: its metadata names a sending session in the
  `openchamber.promptedBy` record `session.send` writes (a non-empty
  `sessionID`), or it is a run of OpenCode's own scheduler
  (`experimental.schedules`), an ordinary steer prompt marked
  `schedule: { id }` with a non-empty `id` (`isAgentPrompt` in `render-page.js`).
  The second has `delivery: "queue"`, which OpenCode delivers
  only after the turn. The user can still move an undelivered prompt between
  queue and steer, also one sent as a steer before the page appeared, and
  OpenCode does that without running the prompt hook again. So the plugin
  remembers the inbox ids of all the user's prompts until they are delivered
  and follows the inbox events (`ctx.event.subscribe`):
  `session.inbox.delivery.changed` to `"steer"` for one of them ends the wait,
  `session.inbox.delivered` or `session.inbox.cancelled` forgets it, and
  `session.deleted` forgets all of that session's. Every other prompt, the TUI's and the
  API's included, counts as the user's. OpenChamber's own background wakes
  (extension waits, dispatch results, pull request watches, restart resumes)
  arrive as synthetic messages, which never reach this hook. Known limits:
  - An agent's `session.send` whose prompt is a slash command (`/review`) goes
    to `client.session.command` (`dispatchPrompt` in
    `../openchamber-sessions/routes.js`), which sends no sender metadata, and
    OpenCode's command endpoint has no metadata field. The command's prompt
    therefore counts as the user's and ends the wait.
  - The user's undelivered prompts are remembered in the plugin's memory
    only. When OpenCode reloads the plugin while a prompt is queued, moving
    that prompt to steer later leaves the wait running until the user answers
    the page.

  A message sent before the page appeared fired the hook too early; the
  server finds it in the inbox instead (`render-page.js`).
  With `share` the page also goes to other people by link and PIN through the
  relay, and their answers come back later as messages
  (`../share-pages/DOCUMENTATION.md`). The `share` input and the description's
  one sentence about it exist only while sharing is available
  (`configureTools({ includeShare })`, decided in
  `../opencode/managed-config-file.js` with `isSharingAvailable`): in
  enterprise mode without a pinned relay the agent never hears of it, and the
  managed config is rewritten when the policy changes.
- `openchamber_image` — `image.generate`, images made or edited by the image
  model the user chose in Settings (`../openchamber-control/generate-image.js`).
  Off by default: enabled only while `agentImageToolEnabled` is `true`, and
  the control service refuses the action when it is not. Never behind Code
  Mode, like render: the chat draws the images in place of the call's row from
  its stored result, which an `execute` script would hide.
- `openchamber_secret` — `secret.run`, `secret.request` and `secret.forget`.
  Its description and parameters live in `secret-tool.ts`, under names of
  their own, since `label` means something else in the web tool. `secret.run`
  asks the shared permission runtime to approve its command line before execution:
  action `shell`, the line `secretRunCommandLine` draws as the resource and
  `<program> *` as the pattern to save. Command parsing uses `secretRunCommand`;
  malformed commands return usage errors before shell approval. Only the shared
  MCP handler sets `secretRunAuthorized` after approval. Secret actions use the
  backend session identity, so payload fields cannot select remembered values
  from another session.
  `secret.request` is a
  card where the user types one secret the agent asked for (`label`, `reason`,
  optional `placeholder`). Both wait, and so does a `secret.forget` with
  `saved: true`, which the user confirms on a card. The managed adapter sends
  the original call id through its scoped MCP client and follows prompt and
  inbox events. User chat replies end the wait; agent and queued prompts leave
  it waiting. Moving a user's queued prompt to steer ends the wait. The service
  checks the inbox
  for a message sent before the card appeared. The value never
  travels through the call: the chat posts it to the server, which writes it
  to a private file, and the call returns only `{ status, file }`
  (`../openchamber-control/secret-request.js`). Direct, never behind Code
  Mode, because the chat draws the card from the call. On by default:
  enabled while `agentSecretToolEnabled` is not `false`, and the control
  service refuses the action when it is, so a stale plugin cannot keep asking.
- `openchamber_usage` — `usage.read`, the provider quotas Settings → Usage
  shows (`../openchamber-control/usage-read.js`): every configured provider's
  result as the page gets it, without `accountLabel`, or one with
  `providerId`. Off by default:
  enabled only while `agentUsageToolEnabled` is `true`, and the action reads
  the setting on every call and refuses while it is not. Each call runs the
  page's readers again, so the description tells agents to read once per
  decision and that a rate-limited provider answers with its last sample. Its
  native MCP description says to read it when the user asks about limits
  or a model choice depends on them, never before every task.
- `openchamber_terminal` — `terminal.list` and `terminal.read`, the terminal
  panel read-only (`../openchamber-control/terminal-read.js`): the terminals
  open in the session's folder and one's retained output as plain text. Off by
  default: enabled only while `agentTerminalToolEnabled` is `true`, and the
  action reads the setting on every call and refuses while it is not. A read
  copies the replay the panel's `attach` snapshot sends
  (`../terminal/runtime.js`), never raw PTY bytes, converted to plain text
  without colour or other control sequences, and the runtime caps it
  (512 KiB retained, at most 256 KiB of text per read); nothing is typed,
  started or stopped. Only this callback reaches the actions: the ordinary
  control route refuses `terminal.*`. VS Code has no such tool, since the
  plugin is not injected there. Its direct entry says to
  read it when the answer is in a terminal the user is looking at.
Both default to on, are toggled in Settings → General → OpenChamber Tools, and take
effect in the running OpenCode within a couple of seconds — OpenChamber rewrites
the managed config file OpenCode watches (see
`lib/opencode/managed-config-file.js`). Installs where the user's own
environment sets `OPENCODE_CONFIG` fall back to `OPENCODE_CONFIG_CONTENT` and
still need a restart for a toggle. Each tool carries only its own actions and
only the parameters those actions use, so turning one off removes its inputs
from the schema rather than leaving them visible. The plugin is injected only
when OpenChamber launches and owns the OpenCode process, and not at all when
both settings are `false`.

- The managed Code Mode adapter exposes session control through
  `tools.openchamber.control` only. Memory, knowledge, usage, notifications,
  schedules and terminal reads have both direct and script entries.
  `openchamber_render`, `openchamber_secret` and `openchamber_image` have direct entries
  because the chat renders their dedicated cards from the original calls.
- Shared Code Mode lists JavaScript paths and TypeScript signatures in its MCP
  definition. Scripts can query `ALL_TOOLS` for full schemas. This contract is owned
  by `../agent-code-mode/DOCUMENTATION.md`.
- The plugin accepts the action's inputs either inside `parameters` or beside
  `action`, because models produce both shapes; an explicit `parameters` object
  wins on a conflict. Rejecting the flattened shape turned a call that plainly
  carried a `url` into "url is required", which reads as a broken tool rather
  than a malformed call. The schema declares the inputs only inside
  `parameters`, and `additionalProperties: true` at the root lets flattened
  inputs and unknown fields (a stale `wait` or `timeout`) through to the
  adapter.

### Why scheduling is its own tool and not part of `openchamber`

Scheduling is a separate intent from running sessions, and its ten inputs
(`taskId`, `name`, `daily` ... `disabled`) rode in the control tool's schema on
every request. As its own tool it can be switched off by someone who never
schedules, and each schema lists only the inputs its actions take. The rest of
the control tool stays one tool: its actions share `sessionId`, `directory`,
`prompt` and `model`, and split apart they would repeat them.

### Why the inputs are declared once and not beside `action` too

Copying every input to the schema root would let the descriptions reach a
model that fills in the flattened shape, but outside Code Mode the schema
ships with every request: the copy costs about 8.7k characters per turn when
all tools are on, and the flattened calls already work through
`additionalProperties`.

### Why every tool is generated from one template

Both tools speak to the same callback with the same envelope; only the action
set, the inputs and the description differ. One template keeps the transport,
metadata and failure handling identical, which is what the caller depends on.

## Runtime flow

1. The OpenChamber HTTP listener binds and publishes its authoritative port.
2. The managed OpenCode config calls `configureTools()` with the enabled tools.
   This updates shared MCP discovery, including when all optional tools are off.
   Separately, its adapter writes the enabled policy plugin under
   `<instance-dir>/agent-tool/` and returns its directory; the managed
   config layer lists that directory in `<instance-dir>/opencode.managed.json` and
   rewrites the file whenever a tool setting changes. `<instance-dir>` is
   `<data-dir>/run/instances/<server-pid>/` (`../opencode/instance-dir.js`):
   the plugin carries this server's tool declarations, so a second server on
   the same data dir must not overwrite it (#4470).
   Antigravity may announce workspace roots before MCP initialization completes.
   Authenticated notifications without a session ID are acknowledged with 202
   for `notifications/roots/list_changed`. The active conversation supplies the directory.
3. `createChildEnv()` adds a random per-child token and the callback URL to the
   managed OpenCode child environment. They are present even while every tool
   is off, so a tool switched on later can call back without a restart. The URL
   points at loopback, except when the listener is bound to one concrete
   address (`--host <ip>`): that socket does not answer on loopback, so the URL
   uses the bound address instead. The limit failover plugin
   (`../limit-failover/`) calls back with the same address and token, and its
   route checks them with `authorizeRequest`.
4. The plugin calls `POST /api/openchamber/agent-tool` with its typed input and
   the session id OpenCode gives the tool; OpenChamber resolves the session's
   directory on its own side.
5. The route delegates the fixed action allowlist directly to the shared
   OpenChamber control service. The CLI uses the same service through its
   authenticated HTTP adapter, so Goal Mode ordering, CLI wait behavior,
   result delivery, partial-failure reporting, and scheduled-task contracts
   have one owner.
6. While the `openchamber` tool is on, the plugin also hooks OpenCode's
   `compaction` and asks `POST /api/openchamber/agent-tool/lead-compaction`
   (same address and token, route in `../session-lead/server.js`) whether this
   compaction is a lead's sleep compaction. A summary in the answer becomes the
   compaction's result and OpenCode makes no model call; no summary, or any
   failure to ask, leaves the compaction to the model.
7. Each action definition owns a short presentation title and a separate
   agent-facing description. The generated schema uses the description to state
   required inputs or one non-obvious behavior, while completed calls use the
   short title in native tool metadata.

## Agent context budget

Every tool's description, action descriptions and input schema ride in every
request, so each rule is stated once, in the fewest words that keep it, at the
level where the agent needs it: the tool description says what the tool is
and the few rules that hold for every call, an action description its required
inputs and one non-obvious behavior, a parameter description its format,
default and when to set it. Field names and JSON types carry the rest.

- Each control tool description stays within 2048 characters, which a test enforces.
  Claude Code before 2.1.296 passes an MCP tool description on only up to
  2048 characters (4096 after), and the plugin that runs it uses whichever CLI
  the user installed; the input schema reaches the model whole. A rule that
  only matters while writing one input, such as the page layout rules on
  `html`, is that input's description.
- The tool exposes one shared parameter object rather than repeating parameters
  in a large per-action union.
- The action schema carries `enum` and no `oneOf`. A node combining `enum` and
  `oneOf` is valid JSON Schema, but some OpenAI-compatible gateways reject it
  and answer with an empty completion instead of an error. Using `enum` alone
  avoids the gateway collision while preventing OpenAPI 3.0 / Gemini schema
  normalizers from collapsing `oneOf` to its first element. Action descriptions
  are folded into the property description.
- A tool with a single action (render, notify) declares `action` as a plain,
  optional string and always runs its one action. A weaker model put the whole
  render call into `action` as a JSON string, title included, with the html
  beside it; the strict action list refused that before the tool ran, and every
  retry sent the whole page again. Such a string is revived, and its fields
  fill only what the call did not already carry.
- Obvious fields rely on their names and JSON types. Parameter descriptions are
  reserved for formats, dependencies, scope, and behavior that cannot be safely
  inferred from the field name.
- `title` carries no description in the shared map because it means a session
  title in the control tool. Memory states what its own `title` is: left
  undescribed, the model had nothing to go on and sent `name` for it
  repeatedly.
- Session dispatches never wait. An agent that needs the outcome sets
  `returnResult`: the call still returns at once, with
  `resultDelivery.status: 'pending'` and a note telling the agent not to poll
  or sleep, and the session's final answer is delivered into the calling
  session when it finishes (`../dispatch-results/`). The schema carries no
  `wait` or `timeout`, and the adapter answers a stale `wait`, `timeout`, or
  `lastAssistant` on a dispatch with a usage error naming `returnResult`
  (`agentOnlyUsageError`). `session.messages` does not wait either: it reads
  what is there. The control service keeps `wait` for the CLI only.
- Boolean inputs cross two checks. The generated adapter normalizes exactly
  the strings `"true"` and `"false"` for the fields the calling tool's own
  parameter schema declares `type: 'boolean'` (derived from that schema at
  generation time), because a harness can stringify a boolean on the way and
  every downstream `=== true` would read it as false. Every other value keeps
  its identity, and the server check still refuses it: the plugin forwards raw
  JSON, so a field declared `type: 'boolean'` in any tool's schema that arrives
  as anything else fails the call with a usage error naming the field
  (`nonBooleanParameterError`), before any action runs. A callback that
  bypasses the adapter is refused the same way, so the strictness never depends
  on the plugin having normalized first.
- `parameters.link` for `session.link` can arrive as a JSON string even though
  the schema declares an object (#4591). The generated entry parses it once
  before the merge and keeps the result only when it is a plain object;
  anything else reaches `linkInputSchema` unchanged. The knowledge tool's
  `dependsOn` gets the same treatment, kept only when the parse is an array: a
  model sent it as a JSON string beside the action, where the schema gives it
  no type. No other field is revived, so prompts and titles that happen to look
  like JSON stay text.
- Managed OpenCode and Antigravity sessions delegate through the OpenChamber
  MCP tools `spawn_agent`, `send_message`, `followup_task`, `list_agents`,
  `wait_agent`, and `interrupt_agent`. The default fork inherits the active
  history and model. A child created with `fork_turns: "none"` starts with its
  assignment and may select a model and reasoning variant. Messages to idle
  agents await their next turn. A follow-up starts or steers the child's turn.
  Each child's terminal outcome produces a report in its parent session.
  `session.*` creates, sends to or forks a separate session when the user
  explicitly asks for one they will follow and talk to. The model-facing schema
  omits `ownWork`, and the agent callback refuses that parameter before dispatch.
- The tool exposes only agent-relevant actions
  (`OPENCHAMBER_AGENT_TOOL_ACTIONS`): `schedule.status` stays CLI-only because
  `schedule.list` already returns scheduler status, and enable/disable are one
  `schedule.toggle` action driven by the `disabled` boolean.
- Created sessions and scheduled tasks are user-facing work the user follows
  up with. Explicit user requests to create, send, or schedule apply even when
  the work relates to the current task.
- Optional behavior switches (`worktree`, `pullRequest`, `goal`, `agent`,
  `variant`, `returnResult`) state their default and an explicit "only when
  the user asks" rule so agents do not invent worktrees, goal mode, or result
  deliveries the user never requested.
- `pullRequest` is a pull or merge request number in the project. The session
  starts in a worktree made from it the way the New worktree dialog makes one
  (`../git/DOCUMENTATION.md`, *Worktree creation from a GitHub pull request*);
  everything else about the request is resolved on the server.
- `session.moveToWorktree` moves the calling session (or `sessionId`) into a
  new worktree of its repository (`../openchamber-sessions/worktree-move.js`).
  `worktree` is required there and `startRef` defaults to the repository's
  default branch; `existingBranch` checks out a branch that already exists
  instead, local or remote (`origin/feature`), and cannot be combined with
  `branch` or `startRef`. `carry` names the files whose uncommitted changes
  go along; nothing else moves. The tool description introduces
  the move: what it does, when a checkout looks busy,
  and that whether to use it depends on how the user works, so the agent asks
  first unless the request already calls for separate work. It also says
  why to prefer it over `git worktree add` (the session moves along). It is an
  introduction on purpose. It used to be a rule in every session, with a
  setting to move unasked, and that made one person's workflow everybody's.
  The session context names the branch (`../session-knowledge/`), and
  OpenCode tells the agent when it changed between its messages, which the
  agent cannot see for itself.
- Detailed combination rules are enforced by the shared control service and
  returned as actionable usage errors only after an invalid call. Per-action
  examples and a repeated per-action parameter schema are intentionally omitted.

### Why the plugin removes some of OpenCode's own tools

While the control tool is on, the plugin's tool transform removes
`opencode_worktree_create` and `opencode_models` (`OPENCODE_TOOLS_REPLACED_BY_CONTROL`).
OpenCode registers its tools before config plugins and replays transforms in
that order, so the removal reaches them, and a removed tool leaves the Code
Mode catalog too. Two ways to do one thing made agents pick by accident:
`worktree_create` checks out a detached copy of the current commit and leaves
the session behind, so on someone else's branch it starts from their commits,
where `session.moveToWorktree` and `session.create` with a worktree branch
from the default branch. `models` searches the whole catalog; `models.search`
does the same without the models the user hid in the picker and with
favorites and recent models first. `session_move`, `session_rename`,
`worktree_list` and `worktree_remove` stay: the control tool has no
equivalent, and `session_move` is the only way to move a session into a
directory that already exists. OpenCode's system line that points agents at
`session_move` after creating a worktree stays with them.

### Why a rule about when to act lives only in the session context

When to link an issue, save a memory or draw a page is stated once, in every
session's context (`../session-knowledge/`), and no tool description repeats
it. A trigger has to reach an agent that has not thought of the tool yet: told
only in the `session.link` action, an agent investigating an issue never linked
it, and with the rule in the session context the next agent linked the issue
first thing (2026-10-02). The tool descriptions carried a second copy of each
trigger, which cost about 2,000 characters per request and pushed two of them
past the 2048-character cut.

### Why the terminal is its own tool, off by default

A terminal is the one surface here whose content the user did not write for the
agent: it may hold a token they pasted, a password prompt, or a log line from a
service they are debugging. Leaving it inside `openchamber` would hand it to
every session the moment that tool was on, which is on by default. Its own row
makes the trade visible and reversible, the same shape `openchamber_image`,
`openchamber_notify` and `openchamber_usage` use, and the setting is read again
on each call so a materialized plugin cannot outlive the decision.

It has a direct MCP entry and a Code Mode catalog entry. The description says
when to read it: the answer is in a terminal the user is looking at.

## Security invariants

- The callback accepts same-machine requests only and requires the current
  per-child bearer token using a timing-safe comparison. Same-machine means a
  loopback source, or, for a listener bound to one concrete address, a source
  equal to that address: the OS sources a local connection to `<ip>` from
  `<ip>`. A wildcard bind keeps the loopback-only rule, and another machine on
  the network always arrives with its own address.
  `callback-address.js` owns this rule; the repository credential helper
  (`lib/git/repository-credential-runtime.js`) reaches the server the same way
  and shares it. The bound address is read at call time, so a pipe listener or
  one not yet up falls back to loopback.
- The token is never persisted, logged, returned to the UI, or written into
  the materialized plugin.
- The callback's action allowlist is the union of the managed tools' action
  sets, which stays narrower than the full control surface.
- The plugin adds the callback host to `NO_PROXY`/`no_proxy` inside the managed
  child when it loads. Without that, an `HTTP_PROXY` in the child's environment
  would receive a non-loopback callback, token included, because `fetch` has no
  per-request way to skip the environment proxy.
- Inputs map to a fixed action and parameter allowlist. There is no arbitrary
  CLI, shell, route, or URL forwarding.
- Session/worktree deletion and project-path registration are not exposed.
  OpenCode's own `worktree_remove` stays available to the agent, behind the
  `edit` permission, so the control tool's description says only that this
  tool cannot delete.
- A cancelled turn aborts the session's in-flight actions. OpenCode 2 gives a
  plugin tool no abort signal and the plugin's request stays open, so the
  server tracks in-flight actions per session and `abortSession(sessionID)` is
  called from the event dispatch in `server/index.js` when the stream reports
  `session.idle` with `aborted: true`; the abort signal then reaches the
  shared service as before. A dropped HTTP request still aborts as well.
- A call the user stops ends as a stopped call: when `context.signal` has
  aborted, the generated `execute` rethrows instead of returning an `ok:false`
  envelope. Since OpenCode 2.3.0 a tool that reads its signal stops
  cooperatively and whatever it returns is recorded as the result, so an
  envelope would store a completed call, and the chat drops a completed page
  or secret card that is not `ok` (`renderedPage` in `lib/opencode/tools.ts`).

## Result contract

Every completed call returns a result object with a declared output schema.
Code Mode scripts can read its fields directly. Display content retains the
same JSON envelope:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "action": "session.create",
  "data": {}
}
```

Command and operational failures use the same envelope with `ok: false` and
an `error` object. OpenCode-level cancellation can still produce a native tool
error state. No output schema is declared, so the envelope travels as text
content and a result never carries an `output` field: OpenCode rejects a result
that declares output without a schema.

## Runtime parity

The managed `openchamber-question-tool` configures native MCP discovery of
`request_user_input_async` through the same authenticated callback channel. Its durable form and answer lifecycle is
owned by `../agent-question/`; ordinary form replies use the existing form routes.

The separate `openchamber-command-tool` plugin configures native MCP discovery of
`exec_command`, `write_stdin`, `clock_sleep`, `store` and `load` for managed
OpenCode. Their service shares this runtime's authenticated callback channel.
Its command ownership, waiting, session memory and PTY contracts are in
`../agent-command/DOCUMENTATION.md`.

`control-mcp.ts` exposes memory, project knowledge, usage and notifications through
the standalone `/api/openchamber/control-tool/mcp` endpoint. Managed agents discover
them through the `openchamber` server at `/api/openchamber/code-mode/mcp`, alongside
the script execution tool. Its direct
tools retain their `openchamber_*` names, settings and action result envelopes.
The same MCP server exposes `openchamber_schedule` and `openchamber_terminal`
directly. Managed models access `control` exclusively through scripts.
Code Mode calls use `tools.openchamber.control`, `.schedule` and `.terminal`.
It also exposes `render`, `image` and `secret` as direct tools
`openchamber_render`, `openchamber_image` and `openchamber_secret`. These card tools are excluded from the script catalog.
The calling backend supplies identity and cancellation. The shared MCP service
records original call IDs and page-answer metadata. The host handles native
user-input events; the OpenCode adapter forwards its prompt and inbox events.
Control keeps the `openchamber` permission action, including configured rules
and saved approvals. Its execution uses the control action allowlist.
The shared permission runtime checks access before invocation. Shared MCP
handlers attach activity metadata after completion. Execution uses the existing control service.

`mcp.ts` owns Streamable HTTP connection handling shared by the command, browser,
question, file, control and Code Mode services. They use the same listener and callback authentication.
`catalog.ts` owns the model-facing server names and HTTP paths. OpenCode's
configuration plugins and the host's ACP injection use this same catalog;
backend adapters supply the authentication and session identity.
Code Mode connects to the shared server factories through SDK in-memory transports.
`mcp-services.ts` owns their script registration, authenticated routes and shutdown.
`mcp-context.ts` defines the injected session, call and cancellation context.
Backend adapters resolve that identity outside model arguments; OpenCode's adapter
in `../opencode/mcp-context.ts` reads its session metadata. The host resolves the
working directory from the application session. The identity resolver is required;
shared services do not select a backend implicitly.

- Web and Desktop managed OpenCode: injected automatically.
- External OpenCode selected with `OPENCODE_HOST` or skip-start: not injected,
  because OpenChamber does not control that process environment.
- VS Code: not injected; the extension owns a separate OpenCode lifecycle.
- Hosted and Capacitor mobile clients use the server's managed OpenCode tool
  when connected to such a server; no tool runs in the client runtime.

## The calling tool is part of the request

Each generated tool sends its own name with every callback. Models routinely
drop the namespace their tool's name appears to supply — `openchamber_memory`
asked for `memory.read` gets called as `read` — and resolving the bare name
inside the calling tool's action set makes that unambiguous even where it is not
globally (`delete` belongs to both schedule and memory).

Resolution never reaches outside the tool that asked: `open` from the memory
tool fails rather than driving the browser. An unresolvable action answers with
the actions that tool actually has, because an error that only says
"unsupported" leaves the model to guess a second wrong name — which is exactly
what happened before this existed.

## TypeScript boundary

`callback-address.ts` accepts listener and socket addresses as strings, null or
undefined. An absent host and a wildcard bind use loopback. Normalization keeps
the existing trimming, case folding and IPv4-mapped IPv6 handling. Its callers
are this folder's runtime and `../git/repository-credential-runtime.js`; imports
keep their `.js` specifiers.

`runtime.ts` owns the callback envelope, tool options, dependency contract
and result envelope. Action fields remain unchecked until their owning service
validates them. `AgentToolInput` extends the control service's `ControlInput`
with the adapter and tool-specific fields. Execution options and successful
results come from `../openchamber-control/service.js`; partial failure fields
retain the unchecked types exported by `../openchamber-control/error.js`.
Express uses `../shared/http-contracts.js`.

The injected execution and directory-resolution callbacks are optional typed
functions, so their presence checks no longer repeat `typeof`. Every `typeof`
in generated JavaScript remains: tool inputs, parsed JSON, callback responses
cross an untyped process boundary.
Array and own-property checks remain for revived inputs, parameter selection
and action-title dictionaries, including names inherited from Object.

The runtime imports action definitions, render
limits, sharing limits, shared guards and the callback-address helper. Its
external inputs are HTTP JSON, socket addresses and authorization headers,
listener host and port, the injected session-directory resolver, and the control
service's returned values and thrown failures. The generated plugin additionally
reads callback URL/token and proxy environment variables, tool inputs, session
compaction hooks and HTTP response JSON. Their
validation and failure handling stay unchanged.

### Why plugin source stays standalone JavaScript

OpenCode loads the generated plugin through a bare dynamic import and requires
a directory with a package manifest resolving its entrypoint. The plugin imports
nothing and declares plain JSON Schema. Its generated comments and source text
remain unchanged by the server's TypeScript conversion.

## Shared MCP permissions

`permissions.ts` evaluates configured action and resource rules for command, file,
browser, asynchronous question and control MCP calls. The last matching configured
rule wins. Configured denies take precedence over saved approvals. Requests that
need approval publish `permission.asked` through the global event hub and wait
before executing the operation. Cancellation closes the request.

`permission-routes.ts` serves these requests through the existing permission HTTP
API. Pending lists include both backend and shared requests. The existing clients
and automatic approval modes use the same events and replies. A rejection closes
pending requests in that session. An always reply saves the proposed patterns in
`tool-permissions.json`, scoped to the project, and resolves matching pending calls.

The OpenCode adapter in `../opencode/tool-permissions.ts` reads the session's agent,
configured permissions, project and backend saved approvals. It supplies this data
to the shared evaluator. The managed plugins configure MCP and activity metadata.
Web and Electron run the shared service; hosted and Capacitor clients use their
connected server. VS Code and external OpenCode retain their own tool lifecycle.
