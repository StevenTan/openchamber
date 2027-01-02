# Conversation backends

## Ownership

The conversation index owns the global archive counter and tracks files by
session and message. Tool arguments, text results and inline attachments share
`conversations/tool-archives/`. For ID n, the directory is floor(n / 1000)
and the filename stem is n modulo 1000. For example, ID 1234 gives
`1/234.input.json` and `1/234.output.txt`. Inline attachments have independent
IDs. Images use their image extension. Other files use the filename extension
or `.bin`. The counter survives restarts and deletions.
Forks share the files of inherited messages, even through session ID changes.
Reverting or deleting messages releases their references. Only the last
reference removes a file. Older logs retain their original paths.
When a summary shortens several archive references, the first number can be
a shared directory or a file ID. Resolution checks the registered paths.

Editable failed patches live in `conversations/patch-drafts/`. The
`patch_drafts` index records the owning session, path and whether the file
is available for retry. The draft file holds the current text. Session ID
changes transfer ownership and forks leave the original draft with its owner.
Applying a draft removes it on success. Session deletion removes any remaining
drafts. Original tool arguments and shared archives keep the submitted input.

Code Mode child activities marked with `codeModeParent` stay in the session
database with their arguments, status and up to 64 KiB of text each. Live
events and pages requested with `partShells` defer child results to the
single-message read on expansion. Detailed history reads and forks retain
the stored text. Only the outer call contributes archive files and a tool
record to the recent context. Older unmarked activities keep their existing
archive and history behavior.

For `exec_command`, `write_stdin` and Code Mode `execute`, Antigravity receives
up to 10,000 bytes of serialized text over MCP. Larger previews carry a
message and call reference. The PostToolUse hook reads the recorded preview
for that conversation, tool and call and supplies it to the model through
`overwriteResult`. If the record is unavailable, the shorter MCP preview
remains usable. The in-memory command response to a script is independent
of that ceiling.

The host starts Antigravity through the official ACP SDK. Its process, settings,
native profile and conversation records belong to OpenChamber's data directory.
The executable can be configured in General settings. With the default `agy`
command, the host uses an existing PATH installation or its downloaded binary.
When neither exists, settings offers installation. The install action downloads
the platform release from Google's manifest, checks its SHA-512 digest and places
it under this backend's `bin` directory. Explicit executable overrides are used as configured. Web, Electron and
mobile clients use the host routes; the VS Code extension uses OpenCode.

The host records AGY's native `search_web`, `generate_image` and `manage_task`
events on the assistant message that started the call. ACP can signal completion
without sending the result. When a prompt settles, before automatic compaction
or a live fork, the host reads the conversation's native database in read-only
mode. It matches step type 132 by call ID and tool name (fields 5.4.1 and 5.4.2).
Result text comes from 140.2.1, errors from 31.2 and generated image MIME type
and URI from 140.2.4.1 and 140.2.4.5. Startup checks previously indexed native
calls for missing results. The host fills existing empty logs in place.

Generated images stay in the native conversation's artifact directory.
Only files inside that directory can become image attachments from a native
result. The archive shares identical images on the same message. Assistant
Markdown continues to use the shared image authorization routes.
Before starting ACP, the host copies the shared profile configuration into
`run/instances/<server-pid>/antigravity/config` and updates `openchamber` and
`request` in that instance's `mcp_config.json`. ACP uses the shared
`profile/antigravity-acp` for login and history. Both servers use the current loopback port, eager
tool definitions and `timeoutSeconds: -1` to disable Antigravity's connection
and tool-call deadlines. New and restored sessions pass an empty ACP server
list. Code Mode shows command and file signatures inline. Scripts can look
up the full schemas for all available tools in `ALL_TOOLS`.

AGY sends the complete enabled skill catalog on first input and after
compaction. The instruction journal keeps per-name hashes of descriptions
and paths. Later inputs carry additions, replacements and removals. A rewind
restores the earlier catalog state with the other instruction hashes.
Legacy journal entries with a single digest require a full catalog on the next input.
The ACP text blocks include blank lines between context and numbered input
because the receiver concatenates them.

The shared recent context includes a `stored-values` block for up to 20 keys
most recently saved or read in the current session. It records keys, JSON byte
sizes and optional descriptions. The checkpoint marks individual keys and
descriptions over 512 encoded bytes as omitted. Values live in the local
`session_store` table of the conversation index and survive restarts.
`await listStores()` returns the current list with complete keys and descriptions.

A cross-backend transfer creates a session with the other backend's defaults.
The catalog publishes it after copying the transcript and inheriting the folder.
The source model generates the eight-section summary in the background, even
for short histories. The target can change models immediately. Sending, queuing,
compacting, forking and further transfers wait for the summary. A failed or
interrupted summary leaves the copy intact. Retry updates the same notice and
requires the original conversation to still end at the copied message.

OpenCode uses
session generation. Antigravity uses a disposable copy of its native conversation.
The transfer notice and a pending checkpoint with that summary and the 40K
layered history commit together. The next input consumes it. Transfer itself starts no target turn.
Another transfer before that input includes the pending checkpoint in the
summary request.

`GET /api/conversations/:id/message/:messageID/checkpoint` returns the readable
checkpoint items in order, or null when the payload is unavailable. A transfer
reads the matching synthetic input or the staged input before first send.
Antigravity reads the checkpoint step for that native input and checks the
summary. OpenCode projects its replacement window and marks reconstructed
summary blocks. Encrypted parts contribute a byte count only.

The shared history builder indexes the final chronological entries after
sampling, truncation and restoration. The compaction or transfer notice owns
`metadata.openchamberHistorySpans`. The bundled OpenCode runner persists it
with the replacement window even if summary generation fails. These offsets
stay outside model input and do not count against the history budget.

Sequence zero holds the read-only transcript and the transfer notice before
the target's native turns. Each copy owns its message IDs, diffs and Code Mode
store. Archive references keep shared files alive until their last owner is
deleted. OpenCode pages across the two histories in either direction and
counts imported user messages when resolving a turn number. Native operations
such as revert can only target the new turns.

Managed OpenCode keeps OpenAI native compaction. For manual and automatic
compactions the bundled CLI requests the shared 22K/14K/4K history from the
authenticated local `agent-tool/compaction-history` route. It sends the last
covered message ID and the user count through that ID. The host pages backward
through original messages, merges recorded tool activity and archives files.
It skips older checkpoints, reasoning, system messages and skill bodies.
The route also supplies the same eight-section prompt as Antigravity and
transfers. The current model generates a readable summary alongside native
compaction from the same covered conversation. Only the generation receives
the prompt. It runs over HTTP with tool choice disabled and is metered as
generation, so the compaction row still reports the native request's usage.
The row stores the summary once. Replay places it before the historical block
and encrypted item. The historical block replaces the trigger's retained
users or the endpoint's user copies. If generation fails or is incomplete,
the native checkpoint and historical block still apply.
When automatic compaction runs before a model call, input delivered after the
last assistant step stays outside both requests and the historical block.
It follows the checkpoint with its original attachments.
Standalone CLI sessions, other providers and plugin-supplied summaries keep
their own retention policy.

For Antigravity, manual and automatic
compaction send `antigravity-compaction-prompt.txt` to the original ACP session.
The host collects summary text privately and the PreToolUse hook denies tools
during this request. The shared runtime exposes one compaction message from
start through completion, failure or cancellation. Once the checkpoint commits,
the completed message carries the model's summary alone, the recorded model and
the token usage of the summary input. Session totals still come from turn usage.

After the worker closes, the host verifies the native input boundary and writes
a type 23 checkpoint in the same transaction as the instruction reset.
The checkpoint replaces history through its own index. Protobuf field 30.5
holds the text. Field 30.30 is omitted because it would replay old inputs.
It separates the model's `<summary>` from the host's chronological `<recent-context>`
inside `<conversation-checkpoint>`. Both hold historical text in CDATA.
Before storing readable summaries for AGY, managed OpenCode and transfers,
the host checks numeric tool archive references against that session's
index. Unique matches can restore omitted directories. Ambiguous or
unknown references stay visible with a warning for history lookup.
Managed OpenCode uses the authenticated `agent-tool/compaction-summary`
route for this step. Encrypted provider data stays intact.

The eight-section summary merges prior decisions with newer evidence. It
preserves goals, constraints, verified milestones, rationale and the point
reached even when a request spans several checkpoints. It quotes wording
when precision matters and cites explicit user numbers for retrieval.
Binding constraints and the reasons for confirmed decisions survive topic
changes. Corrections replace superseded details. Findings retain their scope,
evidence and source references. Open issues retain failed attempts, outcomes
and remaining checks, with hypotheses kept separate from verified causes.
It retains hard-to-recover facts, Git state and up to 15 relevant paths.
The final section groups reusable outcomes by topic, including their limits
and lookup references. It draws on every section of earlier summaries so
older checkpoints can contribute even without a separate history section.
Later evidence updates these entries without reopening completed tasks.
The checkpoint describes earlier conversation
as history. The internal continuation resumes the unfinished request without
announcing the summary process or suggesting a change of agent.
OpenCode, Antigravity and transfers share a 40,000-token history budget.
`gpt-tokenizer` counts escaped rows with `o200k_base` and checks the complete
`<recent-context>` block, including its header and wrappers, before saving
section offsets. Checkpoint metadata stores the readable text counts so
opening a card does not require tokenizing the same history again.
Unused space carries
over to the next older layer. The labels `[user N]`, `[assistant N]` and
`[assistant summary N]` identify the same turn for `session.messages` with
`messageNumber: N`. Only final answers and their recaps carry a reply number.
Intermediate commentary uses `[assistant]`. Numbers count user messages from
the start of the retained session, including attachment-only messages and
follow-ups. A fork retains its prefix numbers and a rewind frees the removed numbers.

New user inputs carry the same `[user N]` prefix in the model request.
Antigravity counts admitted user messages before sending the ACP prompt.
Managed OpenCode assigns the number on inbox delivery, including the host's
imported user count, and renders the label when building model content.
Pending and cancelled inputs have no number. Synthetic context, internal
continuations and summary requests consume none. Stored text stays unchanged
for display, search and copying. Older inputs keep their original rendering.

All three layers retain user references and answers to async questions in
chronological order. These records share the user's turn number.

- Recent 22K tokens keep user and assistant text, supplemental context and
  completed or failed calls with arguments, status, errors, output paths and
  image references. A returned command can still be running. It keeps its
  session ID while running and reports the exit code or signal when known.
  Failed commands include a short diagnostic from their recorded response.
  Code Mode scripts list failed and running child calls in `childIssues`
  with their one-based position, tool, status and available command metadata.
  A later poll supersedes the earlier running status of the same command.
  Repeated waits with empty input collapse to the latest poll. Mixed calls,
  explicit output ranges, input, errors and attachments remain. For child
  commands, `started` links the launch index to the session ID, and `finished`
  reports the ID and exit code of a successful wait.
  Long text arguments over 768 bytes retain up to 192 bytes at each end
  and an `input_file` for the complete arguments. Paths stay intact.
  Archived scripts start with the same byte limits. For successful scripts
  without child issues, a summary or a position outside the newest ten
  reduces the threshold to 384 bytes and each end to 96 bytes. Both together
  reduce these to 256 and 64 bytes.
  After turn selection the host groups retained scripts by 40 from the newest.
  Each group can spend up to 4% more than its original JS previews on code
  and extracted fields, within the remaining recent and overall budgets.
  A row can include `store` keys and `files` basenames from actual child calls
  when its summary and code omit them. File edits and repeated references
  take precedence over isolated reads. These are historical references,
  independent of the current cache inventory.
  Successful pure waits with a summary can omit code. Short scripts, calls
  without summaries, failures and running calls keep their starting previews.
  Long scripts give up space in priority order. Recency, changes, data
  processing, command arguments and later use of keys, files and command
  sessions guide which previews can grow toward 64, 128, 256 or 512 tokens.
  Shortened and omitted code remains available through `input_file`.
  If the latest user message and the work that follows it overflow this
  layer, the history reserves space for the request, its number and its
  attachment references. Requests over 16 KiB keep up to 8 KiB at each
  end. The full text returns when it fits after packing older history.
  Up to 3K of the 22K cover earlier work in that same turn. The selection
  favors answers and references, failures, running commands and command
  outcomes, then file changes, images and subagent launches, then progress
  text and described calls. A file edit inside Code Mode counts toward the
  enclosing script. The newest records can use any unused part of the 3K.
- The preceding 14K keep user messages in order, including steering inputs.
  User text over 512 tokens keeps up to 256 tokens at each end.
  The bundled OpenCode Codex agent and AGY share the turn recap prompt.
  Each successful turn contributes its final answer up to 768 UTF-8 bytes.
  For longer answers this layer uses the model's same-language recap under
  `[assistant summary N]` when available, otherwise up to 384 bytes at each end.
  Recent history and `session.messages` use answer text without the recap.
  AGY reads the raw block from its stored text during compaction. Projected
  text parts carry the recap in metadata. The last assistant message must end in
  text. Earlier progress, reasoning and tool calls stay out of this layer.
  A checkpoint triggered by a finished answer receives its reply ID directly
  because the turn settles after compaction. A partial rewind clears the turn
  outcome and sets the stop reason to `rewound` so earlier progress stays
  out of the answer. Imported turns can lack both an outcome and input origins.
- The oldest 4K keep only user messages and their references. User text over
  256 tokens keeps up to 128 tokens at each end. Both older layers mark the
  omitted token count and keep attachment references outside the text limit.
  Each user message travels with
  its images and other attachments, including messages with no text.
  Other attachments retain their filename, MIME type and archive path,
  local path or original remote URL. If a user message exceeds all remaining
  layers, the history keeps the message number and an excerpt of up to
  512 bytes per end alongside the attachment references. Use `session.messages`
  to read the complete text by number.

The history budget excludes the summary. The archive
root appears once. Successful tool output, reasoning and attachment bytes
stay out of the history block. Compaction archives missing inputs and inline attachments from
older records on demand. For managed calls without an original log, a
`recorded_text` reference may contain only the saved preview.
Earlier messages and output files remain available in history. On failure or
cancellation the host removes the private input after worker shutdown and
counts any input that remains on disk for subsequent forks and rewinds.

Antigravity keeps its native compaction threshold. At 80% of the ceiling recorded
in the latest generation, the managed PreInvocation hook ends the ACP prompt
between model calls and signals the host through a per-conversation marker.
Both hook termination and a final answer report `end_turn`. Only the marker
requests a continuation. The host compacts the same native session, reloads
it and continues within the original turn, keeping one busy interval and one
user message. When steering arrives during mid-turn compaction, the first
steering input carries the refreshed instructions in place of the internal
continuation. Additional inputs follow in order within the same turn.
A final answer that reaches the threshold triggers compaction alone. Internal
inputs use their reply IDs so forks can remap them from the visible history.
The checkpoint retains instruction keys for removal notices and clears their
fingerprints. The next prompt carries the full current instruction set.
Later prompts carry changes and removals.

## Contracts

Antigravity batch deletion uses the catalog's parent and linked-chat relationships
to remove selected descendants before their ancestors. A failed child keeps its
ancestors while other branches proceed. Removing a resident session closes its
worker; removing a released session uses the stored record directly.

- `/api/conversations` and `/api/conversation-catalog` expose shared conversation,
  message, part and catalog records. The registry selects the recorded session
  owner before dispatch. OpenCode requests pass through its readiness, workspace
  and trust middleware; native requests use the Antigravity adapter.
- `/api/conversation-requests/forms` and `/permissions` aggregate pending requests
  for the selected directory. An explicit backend ID scopes a read to that
  backend, including its host-owned permissions. Conversation reply and cancellation routes dispatch
  native requests through the owning adapter. Host-owned tool permissions and
  asynchronous questions use their existing approval and answer-delivery runtimes
  before adapter dispatch.
- `/api/conversation-runtime` serves host-owned location, project, VCS and home
  reads through the projects module, independently of backend readiness.
  Adapters supply backend model and agent defaults and active-session snapshots.
  The host aggregates active sessions across backends. Failed reads return an
  HTTP error. OpenCode configuration reads retain folder trust checks.
- Both adapters use the SDK's shared projections for HTTP records and the UI's
  event contracts. OpenCode transport retains owned-state overlays, hidden-session
  filtering, space routing and message-part shells.
- Session `time.idle` identifies the latest completed turn. Antigravity derives
  it from the stored turn's completion and persists `viewed` in its session
  metadata. `POST /api/conversations/:id/view` records the completion the client
  saw through the owning backend, keeps viewed time monotonic and publishes a
  session patch without changing update-time ordering. OpenCode delegates the
  operation to its native session view endpoint.
- A prepared native session belongs to a draft and becomes the first conversation
  when sent. Its ACP configuration supplies the model and thinking-level catalog.
- The host registry selects an adapter from the shared conversation index. Its
  records restore ownership at startup; preparation and ID adoption register it
  before dispatch. OpenCode is the default owner. Runtime adapters expose one
  `ConversationApi` for session reads, delivery, catalogs and forms. OpenCode's
  SDK client belongs to its adapter factory; the shared context carries a
  directory and request transport. The conversation
  catalog supplies shared session reads and host-owned metadata and archive
  operations around each backend's runtime adapter.
- The host session service owns directory resolution, Chats directories, model
  selection, knowledge synchronization, unarchiving and prompt delivery. OpenCode's
  Auto, goal and worktree flows remain in its host session service. Application
  control readers translate shared records to their existing message and form
  contracts; assistant text remains available as content entries.
- `session-operations.ts` owns create, send and fork orchestration for application
  control and the session routes. Backend preparation supplies the session,
  dispatch operation and backend-specific result fields. The shared lifecycle
  allocates Chats folders, retains them once a session exists, validates existing
  session requests before forking, reports a created fork when later work fails,
  and emits creation events from the returned result. OpenCode preparation retains
  selection defaults, Auto, worktrees, goals and fork inheritance; Antigravity
  preparation uses its native selection and history.
- Creation adopts the composer's host conversation ID while retaining the
  prepared native session. MCP calls resolve to the adopted host ID.
- `conversation-storage.ts` owns paged display messages for both backends in
  `conversations/sessions/<sessionID>.sqlite`. Each database also contains that
  conversation's native turns and recorded file diffs. The shared
  `conversations/index.sqlite` stores both backends' normalized session records,
  backend and native identities, title, directory, parent, archive state, metadata
  and timestamps. SQL queries own directory and title filtering, updated-time
  ordering and keyset pagination across both backends. Drafts and hidden sessions
  stay outside visible lists. Existing OpenCode headers are imported in ascending
  pages when the upstream connects. List reads use the host index before backend
  readiness middleware and report unavailable backends until import completes.
  Import completion refreshes the shared stream's history snapshot. Native events update
  the index before publication. Host changes to titles, archive state and metadata
  remain authoritative across those events and restarts. Backends retain their
  conversation loop, context and compaction. Backend-specific ACP configuration
  and pending forms remain in its native metadata records;
  message bodies, tool results and patches stay in the session databases.
  The host shares a pool of at most five open session databases, ordered by
  last access. `file-history.ts` owns registered input sequence numbers and
  message-attributed file entry versions. Fork copies remap the copied message
  prefix and share compressed content only within each independent session file.
  OpenCode remaps tool diff turn IDs in one pass using an indexed temporary table.
  The catalog hides new forks while history is copied, starting when OpenCode
  returns the child ID or before Antigravity copies its native database. A failed
  copy removes the child. If the host exits during copying, Antigravity startup
  and OpenCode catalog synchronization discard marked copies whose owner exited.
  SQL callbacks are synchronous; async operations acquire a
  connection only when they read or write. The index stays open separately.
  OpenCode reads native transcript pages with the caller's limit, order and cursor.
  Each page merges host-owned tool results by message and call identity; opening
  a page does not import the rest of the transcript. Native tool outcomes settle
  host activities left running after a restart. A failed script also settles
  its unfinished child calls in the same message. Completed host results keep
  their content. History reads persist only the repaired parts. Live message and tool events
  are recorded before publication. Backend context and compaction remain native.
  Startup reads native session metadata and
  the latest small turn summary for each model; message bodies remain on disk.
  Turn records retain input and reply identities, selected models, native input
  indices, measured usage and completion outcomes. Message bodies and tool results
  are stored in message info and ordered part rows. Streamed text, reasoning,
  pending tool arguments and compaction summaries append delta rows; reads
  reconstruct their text. Authoritative part replacement folds its text and
  clears its deltas. Existing message JSON is split into parts when opened.
  Host file patches use compressed content references shared with turn diffs.
  Large patch metadata uses the existing content-shell contract in history pages
  and live events; an exact message read returns the full patches.
  `conversation-runtime.ts` records normalized message events and their insertion
  order before publishing them. History reads query these same messages. The latest
  assistant message for each input includes its native token and context measurements.
  ACP supplies the live token count and raw window. The usage meter takes
  `context.compactionLimit` from the same 80% threshold as the compaction hook.
  During streaming, read only a WAL-backed native database so a read cannot
  block the writer creating the schema. Until the generation is available,
  reuse a measurement for the same model and window. Check again on completion.
  History reads can supply a missing limit on the latest measured reply
  without rewriting stored messages.
  Completing a native reply closes its text and reasoning parts before publishing
  the completed message, so settled media retains its owning session identity.
  Each admitted input records the selected model and variant for its reply,
  including inputs steered into an active turn.
  User-attached context is stored with its text, identity and metadata as synthetic
  records immediately before its user message, including in copied histories.
- Startup converts backend `history.sqlite` files and host turn diff JSON
  records into this storage. Each source is deleted after its data has been
  copied. Active manifests and original file baselines remain on disk.
  Deleting a conversation closes its database and deletes that file and its
  index entry. Archive retains both.
- Shared history pages retain insertion order, requested direction and the last
  returned message identity in their cursor. Indexed message queries default to
  100 records and descending order. Exact message reads use the same stored
  projection. Session pages sort by updated time and identity, with a default
  total limit of 100. Cursors carry the last returned timestamp, identity and
  direction. HTTP lists and application session readers query the same index.
- Managed backends publish normalized SDK events through
  `/api/conversations/events` and `/api/conversations/events/ws`. OpenCode wire
  events, native text deltas and host broadcasts share the global hub's replay
  cursor. A missing cursor or an upstream reconnect requests history repair.
  Native streaming starts independently of the OpenCode upstream connection.
- Titles, archive timestamps and metadata belong to the host conversation
  record. Their writes publish shared session patches without updating native
  backend metadata. Live and replayed native events preserve these owned fields.
- Antigravity prompt steering admits additional user messages and asynchronous
  answers into the running turn. The latest prompt's completion ends that turn.
  Each admitted input starts an assistant message in the shared runtime. Streamed
  text appends to that message; tool completion updates the message that recorded
  its start. Live events, history reads and forks retain this insertion order.
  Existing stored projections are updated once per session database.
- Conversation input uses the host message queue for `delivery: queue` and
  dispatches `steer` immediately through the owning adapter. Queued input retains
  message and context identities, attachments, mentions, metadata and the selected
  model and agent in `message-queue.json`. The conversation inbox combines these
  pending records with backend admission records; canceling a host input removes
  its pending messages through the shared event stream. Context attachments are
  admitted with their prompt in both adapters. Queue deliveries appear in the
  conversation timeline; composer queue controls operate on their own rows.
- Synthetic context retains its identity, description and metadata. `resume: false`
  stages it in the conversation database for the next dispatched input; `queue`
  uses the host dispatcher and `steer` admits it immediately. Staged entries are
  consumed after successful dispatch. Active-session events update the common
  runtime before notifying queue idleness and stream subscribers.
  Antigravity concatenates ACP text blocks. When a prompt carries staged agent
  messages, the adapter frames each sender ID and message body as one JSON record
  and labels the current input. Stored messages retain their original text.
- `ConversationInput.deliver` sends prepared prompts, slash commands and synthetic
  context through the owning conversation adapter. Chat, composer queues,
  scheduled tasks and asynchronous answers share this entry. Model and agent
  selection accompanies queued prompts; background prompts retain their synthetic
  source. OpenCode input serialization uses the official SDK.
- The custom main agent connects to the `openchamber` and `request` MCP servers.
  Commands, files, browser operations and session control run inside Code Mode.
  OpenChamber's MCP services perform approvals. ACP permission callbacks admit
  the call to those services.
- The custom agent's system prompt combines `antigravity-agent-prompt.txt`
  with the shared instructions in `turn-summary-prompt.ts`.
  It follows the Codex default agent's guidance on task completion, permissions,
  communication, skills, tool use and research.
  Antigravity keeps its own named instruction updates, native search and image
  generation, and MCP interaction rules. Current tool definitions supply
  invocation names and schemas. Native
  default prompt components remain excluded. The server build copies the prompt
  as a runtime text asset. Project rules, the skill catalog and host instructions
  are named context entries before the first user input and after compaction.
  A separate prompt used only for compaction asks the model to omit those
  entries and retain current decisions, outstanding constraints, relevant
  failures and tool findings.
  Initial and updated values share the same message role.
  Instruction fingerprints follow native input positions so
  forks and rewinds compare against the retained history.
- The host rotates the MCP credential on each ACP launch and atomically writes
  the configuration with owner-only permissions. The credential authenticates
  the service. AGY's `antigravity.google/conversation_id` in tool metadata
  identifies the active native session, including for forks and subagents.
  Code Mode forwards both values to nested calls. Missing or inactive sessions
  and calls during summarization are rejected.
- Permission and form events enter the common sync contract. Shared MCP services
  own their tool behavior and resource permissions for both backends.
- Enterprise mode blocks the Antigravity process because its providers are
  outside OpenCode's provider policy.
- ACP `usage_update` supplies the current context fill and window. For a single
  input, `_meta.antigravity.turnUsage` replaces the running token breakdown.
  The prompt result settles that turn once. AGY and the session index include
  thought tokens in output. Runtime totals count output and thoughts separately.
- A steered turn has one ACP total across several replies. Native input-step
  boundaries assign generations to those replies while preserving their ACP
  context measurements. Compaction, fork and rewind also read native history
  using the MIT-licensed Protobuf decoder from `nkjDSLcvanv/antigravity-codex-theme`.
- Account quota reads run `agy usage --json` with the configured executable and
  the managed profile. Each group supplies its named windows and reset times.
- Native turn creation and completion anchor the host's shared file diff runtime.
  File mutations persist the reference on the host tool part and publish it with
  live updates. Conversation deletion deletes its host diff records; archiving
  retains them.
- Shared MCP handlers persist tool inputs, results and activity metadata in
  the conversation SQLite message parts, including patches and interaction answers.
  Native MCP invocations receive host-generated UUIDs for card callbacks; JSON-RPC
  request numbers are scoped to individual connections. Managed OpenCode preserves
  its native call IDs.
  Managed OpenCode calls carry their original message and part IDs through MCP.
  The host recorder writes activity under those IDs even when the native message
  header arrives later. It marks result ownership in the part metadata.
  Subsequent native tool events cannot replace that recorded result.
  Transcript reads preserve host parts by exact identity. External OpenCode tools retain
  their normalized backend events. Code Mode child calls have independent part
  IDs and retain the outer call's owning message and turn. The host binds these
  identities when accepting a call; later inputs cannot change that ownership.
- Input origins distinguish human, schedule, agent, tool-response and host
  deliveries independently of the message role. Human input wakes waits;
  unmarked native command output retains unknown origin. The shared runtime
  publishes completed, failed and interrupted outcomes for server consumers.
- Fork requests carry initial host metadata. Antigravity saves it before its
  creation event; OpenCode fork events from an in-flight host operation publish
  after the catalog has stored the requested metadata.
  Stream replay filters already deferred events without adding historical forks
  to the live operation's pending events.
- Session creation applies the host's default approval mode. Draft submission
  awaits the selected mode before dispatching the first prompt.
- History edits use the shared stage, clear and commit routes. Antigravity stores
  the staged message boundary in host metadata. A boundary can be a user message
  or one of its recorded context IDs; commit removes the owning input and its
  attached context together. Commit closes that native worker and acquires an
  immediate write transaction before truncating its SQLite steps and generation metadata together with the
  host display history, and reloads the same native identity on the next prompt.
  SQLite busy errors wait asynchronously in 25 ms intervals for up to 2 seconds
  while the worker releases the database. Each attempt reacquires the session
  database; a failed attempt retains both histories and the staged edit.
  Rewinding an input added during a running turn retains the earlier portion of
  that turn using its input and reply identities and native input indices.
  Workspace files and recorded file diffs stay unchanged. OpenCode delegates
  these operations to its native revert API; VS Code retains direct SDK calls.
- Forks use `/api/conversations/:id/fork`. The Antigravity adapter copies native
  and host history with `session.fork` recording the direct source. Each child
  has a synthetic fork notice at the copy boundary. Its context is delivered
  with the first subsequent input; editing that input retains the marker and
  sends the context with its replacement. Creating a fork runs no model turn.
  Native SQLite history receives fresh conversation and trajectory identities;
  the adapter copies
  host messages and file diffs with fresh message identities. A cut before a
  compaction removes its owning input, including a manual `/compact` request.
  A cancelled compaction can leave no native step. Its input index then marks
  either the end of native history or the first later input to discard.
  A failed copy or initialization removes both child databases before publication.
  A running parent's HEAD fork includes the current user
  message and all content produced so far in its active turn.
  The parent keeps running. Fork permissions inherit the source's effective mode.
  BTW creates a fork through this route and uses the shared side-chat metadata
  and prompt flow. OpenCode uses its native fork API and copies host tool activity
  through the preserved native tool-call identities, including nested Code Mode
  results and the referenced diff records. Workspace files stay unchanged.
  The catalog names new forks `Title (2)`,
  `Title (3)` and onward, follows the recorded ancestry for nested forks, skips
  occupied names and keeps the complete title within sixty characters. Titles
  and ancestry are read from the local index without loading message history.
  Explicit child task names remain caller-owned. Application tool forks use
  the same conversation operation, and indexed titles persist across native
  title events and restarts. Existing fork titles are retained.
  Ordinary and tool-created forks inherit the source's active sidebar folder
  through the session-folders runtime before completion. Delegated subagents
  keep their parent relationship instead of receiving root folder membership.
- The application session service routes ordinary create, send, status, history
  and interruption to the session's backend. Queued messages and scheduled runs
  select that same service. Native scheduled runs use the host's worktree
  lifecycle; goal mode remains an OpenCode capability.
- Session instructions are stored by the host. The OpenCode adapter delivers
  instruction entries; Antigravity delivers changes at turn boundaries.
  A user's direct message settles pending page and secret cards. Synthetic queue
  and scheduler messages leave those cards waiting.
- Antigravity receives user-wide rules from `~/.gemini/GEMINI.md`, followed by
  project `AGENTS.md` and `GEMINI.md` files from the repository root to the session
  directory. Outside a repository, project rules come from the session directory. Entries identify the source
  path and directory scope. The host owns this injection because the custom
  agent excludes default prompt components. OpenCode loads its rules natively.
- File-backed skills use the host's filesystem discovery and configured skill
  directories for both backends. The catalog groups `[name,description]` pairs
  by absolute root for `<root>/<name>/SKILL.md`. Single files and paths that
  differ from that pattern carry their full path under `files`. Models read
  matching skills through shell commands. Skill
  switches and automatic-invocation settings filter that catalog. Explicit skill
  selections attach the file content and directory as conversation context.
  Antigravity uses an empty native skill list with default customizations
  disabled. Its automatic catalog skips the managed OpenCode help file before
  resolving skills by name, so a project skill with the same name stays visible.
  Antigravity uses native `generate_image` with ordered input roles and edit
  constraints in the agent prompt. Only OpenCode session discovery and explicit
  attachments scan the imagegen defaults directory. It stays outside the shared
  picker and a user or project skill of the same name takes precedence.
  Bundled OpenCode reads `/api/openchamber/skills` with the managed tool credential
  and merged agent and session permissions. It stores the filtered catalog as
  an instruction source. Until compaction, the system prefix retains its initial
  catalog and chronological updates list only added, changed or removed skills.
  Compaction promotes the latest catalog to the new baseline.

### Why the recent layer buffers work through the latest request

Both backends scan backwards. A long run of tools can fill the recent layer
before the scan reaches the request. The host buffers one window of recent
work and keeps bounded samples of earlier steps by priority until it knows
the request size. It emits the selected records in chronological order.
Each checkpoint reads the original messages, so a later checkpoint can
recover details omitted from an earlier one without another model call.

### Why script previews share a budget after selection

Giving each script its own token entitlement would crowd out earlier requests
on tool-heavy turns. The host prices both the fields and the escaped row,
including the archive reference that omitting a short script can introduce.
The final pass runs before recording spans so the card and model see the same text.

### Why host-owned fields are stored separately from native updates

The index retains explicit title, archive and metadata values alongside each
normalized session. Backend events can update model, token and activity fields
without replacing those host values. The same projection applies to replayed
events, so reconnecting clients observe the indexed metadata.

An unnamed Antigravity chat sends its first user text to a separate Hydrogen
Low ACP session for naming. Only the resulting title enters the host catalog.
The naming session shares the profile but cannot invoke the host's MCP tools.
After the request it is closed and its
native history and artifacts are deleted. An explicit title takes precedence
over a pending naming request.

## Boundaries

Antigravity retains the five most recently used native sessions. Above that
limit, idle sessions close through ACP while their stored history remains
available. Running prompts and native requests stay resident until they finish.
Reading host history does not start a worker; the next prompt or model change
loads a closed native session with its existing identity.
Loading restores the host's selected model and thinking level before running
the requested operation.

Subagent management and OpenCode-specific configuration stay in their backend
adapters. OpenChamber prefixes the first delegated task with the child and parent
paths, the scope of inherited history when forking, and any nesting restriction.
This guidance travels with the task so the parent's tool definitions stay stable.
Managed spawns use the instance's maximum subagent depth at dispatch time.
The main session is depth zero. The default maximum depth is one for both backends.
The application conversation client includes forks and side
conversations. The ACP wire types have a separate `@openchamber/sdk/agent-backends`
entry point, independent of guest panel APIs.

### Why ownership comes from session records

The persisted native conversation identifies its backend independently of its
public ID. Restoring that ownership before dispatch preserves existing records
and lets ID adoption use the same adapter.

## Google sign-in

Settings starts `agy acp --login`, displays the Google authorization link and
sends the submitted code to that process's standard input. The host owns the
flow and publishes changes through the shared control stream, so reopening
Settings resumes its current status. The CLI's credential file supplies the
signed-in state after a host restart. Completion requires a
successful native session setup, including its model catalog. Cancellation stops
the login process; sign-out uses ACP's native `logout` request. Login and sign-out
stop running Antigravity conversations while retaining their saved history.

The login and conversation processes share a private `GEMINI_HOME` and file
credential storage. `SSH_CONNECTION` selects the CLI's file storage behavior;
the CLI otherwise uses a shared OS keyring even with
`AGY_ACP_FORCE_FILE_STORAGE=1`. This keeps OpenChamber's Google sign-in separate
from the standalone Antigravity application.
