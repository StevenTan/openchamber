# Recorded file history

## Ownership

OpenChamber captures shared file MCP mutations and owns their history. Backend
adapters supply the admitted input and assistant message identities. The shared
Changes view renders history in web, Electron, hosted mobile and Capacitor mobile.
Recording requires an OpenChamber-managed backend.

Each session database at
`<dataDir>/conversations/sessions/<sessionID>.sqlite` contains a `file_turns`
ledger and `file_changes` entries. The data directory follows
`OPENCHAMBER_DATA_DIR` and defaults to `~/.config/openchamber`. The ledger assigns
monotonic sequence numbers when inputs begin, including inputs with no edits.
Repeated assistant steps retain the input's sequence.

## Entries and bodies

A lifecycle entry has a stable `entryID`, path, status and statistics. Creation
and subsequent edits share an entry; deletion is a separate entry; recreation
starts another. Moving a file records both paths. The executor records each
actual write and removal, including multiple actions on one path within a patch.
Changes restored to their baseline have no current entry.

Versions of each entry are attributed to the assistant message that performed
the mutation. Repeated mutations in one assistant message update its version.
A version with no change records absence. Normal reads select each entry's last
version. Forks copy versions belonging to the actual copied message prefix and
remap their message and turn identities, including no-edit rounds. Child history
is independent of later parent writes or deletion.

Patch bodies share compressed, content-addressed hunks in `patch_contents`;
references retain their own headers. Each patch is limited to 2 MiB of
uncompressed UTF-8 bytes. Each session retains bodies for its latest 50 registered
inputs, including tool previews and entry versions. `patchOmitted: 'size'` stays
`size` when its round expires; saved bodies become `expired`. Summaries remain.
Unreferenced bodies are collected at input registration and completion. SQLite
reuses released pages.

`GET /api/openchamber/turn-diffs?sessionID=…&turnID=…` returns the version 2
record's `entries` summaries. Adding `entryID` loads that one entry's body.
The UI does not read current workspace files to supply missing history.
Transcript metadata carries only `{ turnID, revision, error? }`; model results
carry the current file call's summary. Tool activity holds its immutable per-call
preview separately from the round's aggregated entries.

## Capture lifecycle

Original bytes and an active manifest live under
`<dataDir>/turn-diffs/<sessionID>/active/<turnID>`. The file service captures a
baseline immediately before mutation, and Git compares it with the resulting
contents. This supports untracked and external files, symlinks, exact line
endings and empty additions or deletions. A failed patch retains completed file
changes. Capture errors belong to their affected entry.

Per-session serialization orders baseline and database writes. File service
locks order mutations on the same path. Completion waits for in-flight captures
before releasing baselines; failed captures retain their originals. Shutdown
keeps active manifests for continuation. Archive retains history; session
deletion deletes history and baselines. Shell commands do not record file history.

OpenCode's plugin registers input boundaries and terminal execution events.
User messages, compaction and answered asynchronous questions establish input
boundaries; cancellation keeps the current boundary. Antigravity registers each
admitted input, including steering. Both backends use the same file executor.

Existing SQLite turn records and active manifests are converted once, preserving
lifecycle IDs and original baselines. Standalone plugin storage, loose JSON
history and VS Code RPC are outside this history contract.

## Resource costs

Original bytes stay on disk. Only entry summaries load for a list; opening an
entry inflates its body. Compression shares repeated hunks between immutable
call previews and entry versions. Git still generates a complete diff before
the storage size limit is applied, so the limit does not bound diff-generation
memory.
