# Shared file tools

## Ownership

The file MCP service owns local writes, text replacement, multi-file patches and
image attachments. Managed models use `tools.file.write`, `tools.file.edit`,
`tools.file.patch` and `tools.file.view_image` in Code Mode. The shared permission service checks
file access before execution; its OpenCode plugin supplies activity metadata.
The host's turn-diffs runtime owns persisted turn patches; shared UI renders those records.

Web and Electron managed servers register the service. Hosted and Capacitor
clients use their connected server. External OpenCode and VS Code manage their
own plugins.

## Invariants

- The authenticated MCP endpoint resolves the calling session's directory from
  the injected shared context resolver. Model arguments contain file operations only.
- Relative paths resolve against the session directory. External targets require
  `external_directory` approval before `read` or `edit` approval. Mutation approval
  shows the proposed file diffs.
- File mutations retain UTF-8 BOM handling and the upstream text matching and
  patch semantics. Patch input accepts action sections with optional outer
  boundary lines. The service supplies each missing boundary independently. Edits preserve
  source line endings; patches use the upstream patch parser's line-ending behavior.
- Mutation execution serializes overlapping file targets in the server process.
  All patch hunks are prepared before writes begin. A write failure reports
  completed paths; recorded turn diffs compare actual disk contents.
- `file.patch` takes exactly one of `patchText` and `patch_file`. A parse or
  preparation failure saves the submitted text as a private `.patch` file and
  returns its absolute path, a short error and a numbered patch excerpt.
  On a context mismatch, `actual_excerpt` can show up to five nearby lines
  after read approval. These lines inform diagnostics only. Intermediate changes
  staged by earlier sections of the patch cannot supply file excerpts.
- Inspect the draft with shell commands and correct it with `file.edit` or a
  script. The file service checks draft ownership and normal permissions.
  Draft edits stay out of turn diffs and undo. Shell access follows shell policy.
- Applying `patch_file` reads the current draft and repeats target validation,
  permission checks and diff approval. A changed draft invalidates approval.
  Verification failures reuse the same file. Applying a draft claims it before
  writing. A blocked first write releases the claim. Partial application leaves
  the draft inactive to prevent replay. Success removes it.
- Writes apply the requested content. Project formatting commands run separately
  through command tools.
- Text reading and file searches use command tools. Managed agents use shell
  commands such as `cat`, `sed` and `rg` for those operations.
- The file service captures original bytes immediately before mutation and saves
  lifecycle entry after each actual write or removal, including partial writes on failure.
  Direct and Code Mode calls share this boundary.
- Mutation results contain a message, file paths, statuses and line counts.
  Moves include `movedFrom` so clients can refresh both directories on retries.
  Host activity metadata carries the tiny `openchamberTurnDiff` reference.
  Full per-call patches go to host activity metadata for
  approval and transcript display; model results contain the summary only.
  Image results contain the resolved path and
  MIME type, with PNG, JPEG, GIF or WebP bytes carried as MCP image content.
  Images with a frame edge longer than 2048 pixels are scaled proportionally.
  Animated PNGs retain their original bytes to preserve playback, as do images
  within the size limit. Decoding failures return a text-only MCP tool error.

## Decisions

### Shared execution and backend permissions

The service executes filesystem operations independently of an agent backend.
The service checks the calling session's shared permission policy before reading
images or applying mutations. OpenCode supplies its configured rules and saved
approvals through the backend adapter. Transport authentication stays in the
agent-tool runtime.

### Upstream algorithms

The patch parser, edit matching, BOM helpers and keyed mutation locking are
adapted from OpenCode v2.3.2 under its MIT license. The `diff` library generates
approval previews and result diffs using the upstream file-diff implementation.
