# Recent turn context

Routing and session work use `loadAssistContext` from `context.ts` to read
recent human turns. It excludes tool payloads, injected prompts and terminal
turn recaps. The shared record types live in `contracts.ts`. The assistant
itself writes turn recaps as part of its answer. See
[agent backends](../agent-backends/DOCUMENTATION.md).

## History selection

Read backward through the official SDK in newest-first pages of 50 messages
(`{ data, cursor }`) until three human turns are covered, history ends, or eight
pages have been read. A failed page or repeated cursor aborts the read. It is
not treated as complete history. `loadAssistContext` throws for a failed or
stalled read and returns `null` when the bounded history holds no eligible final
answer; both skip classification. At the page limit, use fewer
available human turns. If the latest answer's human request has not been found,
skip classification rather than invent its context.

Three turns retain the substance behind short commit confirmations without
bringing an entire old task back into the prompt. This was compared against
one, five, ten, and full-history contexts on long maintainer sessions. There
is no full-history cache and no assumed provider prefix-cache behavior.

The latest content record must be a completed, successful, non-summary
assistant answer with visible text. OpenCode closes every turn with an `idle`
record and appends agent/model/location switches as records of their own;
`newestContentId` looks past those, so an ordinary v2 transcript still ends in its answer. An `idle` whose
outcome is `failed` or `interrupted` is not skipped: it disqualifies the turn.
Child, archived, and reverted sessions are skipped. A new prompt clears the
revert boundary before its next idle event.

A v2 message carries no `parentID`: a turn is positional, the run of records
between one user message and the assistant reply that follows it. A user message
carries a single `text` plus its attachments, an assistant message a `content[]`
array, and attached context arrives as its own `synthetic` message that folds
into the user message after it. Tool payloads never enter this view. OpenCode
inserts synthetic continuation users during compaction, and those stay within
their human turn; compaction summaries are excluded. An interrupted request
remains context with its last visible progress explicitly labeled as unfinished,
rather than being dropped or called a final answer.

`snapshotFiles` lists the files OpenCode saw change during an assistant step, or
is null when it took no snapshot (snapshots off, not a git folder). Every step of
the turn contributes, and the folder is shared, so another session's edits can
appear in it.

### Attached context and language

The persisted attachment contract is owned by
`packages/ui/src/lib/messages/contextParts.ts`. Its user-facing Markdown
formatter is `packages/ui/src/lib/messages/messageMarkdown.ts`.

The server projects those persisted parts into model context without importing
the UI runtime: code comments, file/chat quotes, browser annotations, PR comments,
checks, terminal selections, and linked repository and tracker items remain attached to
the user turn even when their transport part is synthetic. The OpenCode
`opencodeComment` mirror is also accepted. Unrecognized synthetic prompts and
ignored parts are excluded. Malformed attached text fails the read.
Older messages still carry the legacy kinds `github-issue`, `github-pr`, and
`linear-issue`, which are accepted alongside the current `repository-issue`,
`repository-discussion`, `change-request`, and `tracker-item`. A legacy
`<terminal_context>` block at the end of a user message counts as quoted source
for language selection.

### Input bounds

User text is bounded to 8,000 characters and each assistant answer to 16,000.
Attached quote bodies have their own 4,000-character limit so a large quote
does not consume the user's comment. Excerpts preserve both ends with an
explicit omission marker, including the conclusion of a long final report.

OpenCode message pages still contain complete tool payloads on the wire. A
single long turn can therefore require substantial I/O even though its retained
model context is small. Page/count bounds are not a network-byte quota.

## Decisions

### Why malformed attachment text still fails the context read

`attachedText` reads `metadata.openchamberContext` and `metadata.opencodeComment`
from SDK message records. Their values stay JSON until read. Nullish optional
fields default to empty text; a non-string field where trimming is required
throws `TypeError`, preserving the failed read rather than building a classification request
from incomplete context.

`answeredBy` in `../routing/history.ts` accepts present `undefined` provider and
model properties, matching the objects returned by `context.ts`.
`Array.prototype.findLast` is supported by the shared check's ES2023 declarations.
