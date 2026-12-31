# Agent conversations

## Ownership

This module owns the application conversation model, conversation operations and
normalized event subscription and runtime contracts. `active.ts` dispatches
conversation operations through the backend registry. `../agentBackends.ts`
registers the application's backend factories. Managed clients share the host's
conversation HTTP API for creation, history, sends, selection and interruption.
The host selects the recorded owner and returns the shared conversation model,
including the combined session list and model catalogs. VS Code uses the direct
OpenCode SDK client. Checkpoint details use the owning session's client and
load separately from the message page. The direct client projects OpenCode
checkpoints through the same SDK helper as the host.
Managed backends share the host's normalized live event
stream. Pending permission and form lists use `/api/conversation-requests`, and
replies and cancellation use `/api/conversations/:id`. The host aggregates the
directory's pending cards and dispatches replies to their owner. Sync owns
transcript membership and store writes.
Managed runtime reads use `/api/conversation-runtime` for host location,
projects, VCS, home and the combined active-session snapshot. Adapters interpret
their backend's default model and agent configuration. Directory bootstrap
loads public environment data; OpenCode catalog loading reads its own defaults.
Directory bootstrap still
publishes each successful field independently. An unavailable status snapshot
preserves the held live state.
Application health describes the OpenChamber service. OpenCode startup waits
probe that backend independently; Antigravity readiness checks installation and
sign-in without starting a conversation. Activity and pending-request snapshots
carry unavailable backend IDs. Recovery updates covered sessions and retains
the last observations for unavailable backends.
New-conversation drafts select their backend; existing
conversations retain their stored backend.
Session pages identify backends whose initial catalog synchronization is pending.
Available conversations remain visible, while absent records from those backends
cannot remove cached sessions or the saved active selection.
Application composition supplies the host conversation client and event source
explicitly. Public environment reads use that client; native configuration,
location eviction and native background jobs delegate explicitly to OpenCode.
The shared directory context is also used by the native client, so project
selection and temporary scoped operations observe the same directory.

## Invariants

- Conversation, message, part and event identities are identical in history and
  live updates. Adapters project native records before publishing them.
  Antigravity user text and attachments use the shared optimistic part IDs so
  authoritative updates replace their pending counterparts in place.
- `ConversationClient` supplies session creation and history, model and agent
  selection, sends, interruption and answers to pending requests.
- Unscoped session lookup resolves the session's current directory independently
  of the selected folder. Tool-result completion reads the owning message through
  the backend; ordinary message lookup stays strict to the requested session.
- Session cleanup is captured before creation and remains bound to that backend,
  directory and runtime after selection changes. Pending-request replies apply
  the send selection through the session's backend before submitting the answer.
- Failed authoritative reads reject. Successful empty pages retain their cursor
  semantics; a transport failure cannot become an empty conversation.
- Session records carry `backendID`. Loaded history, new sessions, live creation
  events and persisted records establish runtime-scoped ownership. Operations
  on a known session use its owning backend even when another backend is selected.
  Persisted records without `backendID` belong to OpenCode.
- Viewing a completed turn records its idle timestamp through the session's
  owning backend. Managed clients use the shared conversation view route;
  VS Code delegates to OpenCode's SDK.
- Manual compaction uses the recorded conversation owner. Managed clients call
  the shared compaction route; VS Code uses OpenCode's native SDK method.
- OpenChamber supplies the workspace catalog and filesystem location. Antigravity's
  model catalog belongs to its draft or native conversation and does not replace
  OpenCode's provider configuration. VS Code uses OpenCode alone.
- An `AgentBackend` supplies the conversation client, event source and runtime.
  The source's identity identifies the connection whose replacement restarts sync.
  A subscription owns its existing reconnect and cleanup behavior.
- The runtime supplies health, directory initialization, conversation defaults
  and pending-request snapshots. Native configuration files and authentication
  remain owned by the corresponding adapter and its settings.
- The runtime classifies missing-record errors for send recovery and owns
  directory selection and background-job refreshes after a reconnect.
- Web, Electron, VS Code, hosted mobile and Capacitor use the same contracts.
  Their runtime transport continues to own authentication and relay routing.
- Assistant records can carry an authoritative context fill and limit separately
  from accumulated token counters. Antigravity uses native database measurements
  for context fill, window size and cache counters.
  Context readouts hide unknown Antigravity windows, and model catalogs expose
  limits only for models whose native turns have reported them.
- Historical file patches use the shared host turn-diff endpoint. Antigravity
  turn references project into the same tool metadata used by OpenCode's changed
  file pills and per-turn diff view.
- History edits stage, clear and commit through the conversation's owning
  client. Managed clients use the host routes, and VS Code uses OpenCode's SDK.
  Antigravity commits conversation history without restoring workspace files.

## Decisions

### Shared HTTP transport

Conversation HTTP requests resolve their endpoint and credentials through
`runtimeFetch` at call time. Both the host conversation client and the native
OpenCode SDK use the shared request policy for deadlines, cancellation, routing
errors and server-requested folder trust. SDK error decoding stays in the
OpenCode adapter. Its error exports alias the shared classes so callers retain
the same error identity. Host directory availability uses the shared filesystem
probe and its existing batching window.

### Conversation and backend extensions

The common client exposes conversation operations. Managed clients offer
`transferSession` on the source session and return the new session with its
destination defaults. The target client retries failed summaries with
`retryTransferSession`. OpenCode-specific filesystem,
configuration and advanced session operations remain with the OpenCode adapter,
alongside the native projections used by those operations.

### Conversation defaults

Shared configuration snapshots contain the default agent and formatted model
selection. Native settings are read and interpreted by the adapter before these
snapshots reach sync and composer selection.

### Transport ownership

Managed backends subscribe once to `/api/conversations/events/ws`, with SSE at
`/api/conversations/events` as the transport fallback. The host translates native
events and publishes the shared SDK event model with replay cursors. VS Code's
direct OpenCode source translates its SDK wire events locally. Both sources use
`event-pipeline.ts` for batching, authentication, reconnect and backpressure.
Sync consumes normalized events and retains its transcript reconciliation.
