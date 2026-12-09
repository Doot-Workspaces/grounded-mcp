# Changelog

## Unreleased

### Fixed — calendar find window and optional attendees (2026-12-09)

- **`calendar` `find` silently dropped `timeConstraint.timeSlots`.** Only lowercase `timeslots` was read, so a Graph-cased window was discarded, Graph fell back to working hours (to 17:00 IST) and an attendee was reported busy after 17:00. Both casings are now accepted and sent as `timeslots`, `activityDomain` is kept, and an unrecognised or empty shape, or supplying both `timeSlots` and `timeslots`, returns an error instead of being ignored.
- **Optional attendees were impossible.** `create` forced every attendee to `required` and the schema rejected objects. Each attendee may now be an email string (required) or `{email, type: "required"|"optional"|"resource", name?}`, on create, find and update. An invalid type, or the same address listed with two different types, returns an error. On update with `attendeeMode: add`, an object with an explicit `type` changes the type of someone already invited (RSVP kept); a plain string never does.
- Tests: `server/tests/calendar-find-and-attendees.test.js` (15 tests).

### Added — Teams sending checks and conflict surfacing (2026-11-05)

Each item comes from a repeated Teams or calendar failure seen in production use.

- **Mention check on every Teams send and edit** (`server/utils/teams-mentions.js`). Email ids in `mentioned.user.id` are resolved to AAD GUIDs (read-only `users/{upn}` lookup). A send or edit now fails before the message is posted when an `<at id="N">` tag has no `mentions` entry, an entry has no tag, an id repeats, a user id is not a GUID, or mentions JSON sits inside the content. A plain `@Name` produces a warning in `preview_message` only. The mentions-JSON check needs a quoted key or a `mentions: [` / `mentions: {` shape, so prose such as "Key mentions: the board report" sends normally. Source: the 2026-07-20 email-in-id near miss.
- **Channel `create_message` carried no mentions.** It silently dropped the parameter; it and `reply_to_message` now run the same check and pass mentions through.
- **`teams_chat` `preview_message`.** Dry run for the draft-then-yes gate: renders, resolves mentions, runs the checks and returns a verdict, the plain-text preview and the HTML. Sends nothing.
- **`teams_chat` `thread_state`.** Reads the last messages (up to 50) and reports who owns the ball, our unanswered burst, and mentions of us since we last spoke. System events never count. Only user-authored messages count, so bot and Workflows posts never take the ball. Messages are read newest-created first. Rule set 2026-05-22: the last human message owns the ball.
- **`calendar` `find` shows conflicts.** Slots with confidence below 100 print CONFLICT and name each non-free attendee; tentative is labelled as counted busy by Graph but possibly usable. Rule: "Most attendees" is a hard conflict and Tentative counts as busy.
- **Tests**: `server/tests/teams-powers.test.js` (20 tests). Two assertions in `teams-chat-mentions.test.js` now use a GUID-shaped id instead of a placeholder string.

### Behaviour change

A send that previously went out with a mismatched tag and mentions entry, or a non-GUID mention id, is now rejected with `Mention check failed, nothing was sent`. Callers must pass a GUID or an email.

### Added — consolidation from runtime fork

This release brings Grounded MCP in line with work developed in the downstream
fork used for the `product@dhwaniris.com` runtime. Going forward, Grounded MCP
is the single source of truth for all MCP connector work.

- **Unified `renderOutbound({content, target})`** — one canonical formatting pipeline. Parses input to an AST (paragraph | bullet-list | divider), then serializes target-specific (Teams uses `<div>`, Email uses `<p>` wrapped in an email-safe HTML shell).
- **Inline HTML preservation** — `<strong>`, `<em>`, `<a>`, and `<at>` mention tags survive round-trip through the AST and serializers. Teams `@mention` markers pass through `escapeHtml()` verbatim (placeholder substitution) so Graph doesn't reject mention sends.
- **Calendar event bodies routed through `renderOutbound`** — calendar invites get the same formatting discipline as Teams and email.
- **Markdown detection with warning** — `detectMarkdown()` exported; `renderOutbound` emits `console.warn` when markdown is detected in outbound content. Content is not modified — callers are expected to pass explicit HTML if they want bold/italic. This replaces the silent-strip behavior from v1.0.0.
- **CI gate** — `.github/workflows/server-tests.yml` runs Jest on every change touching `server/**`, with a dedicated "format discipline" step that re-runs outbound-format, Teams, and Teams mention tests independently.

### Added — outbound attachments

- **Outbound attachments for `mail.send` and `mail.draft`** via new `attachments`
  parameter (array of absolute local file paths). Inline-only path: total payload
  capped at 3 MB (Microsoft Graph's inline `sendMail` ceiling); larger files are
  rejected with a clear `TOTAL_SIZE_EXCEEDED` error.
- **Path allowlist** for outbound attachments: only paths under the project
  directory, `~/Documents`, and `~/Downloads` are accepted by default.
  Override via `ATTACHMENT_ALLOWED_ROOTS` env var (semicolon-separated absolute
  paths).
- **`server/email/build-attachments.js`** — new module that validates paths
  (absolute, no null bytes, no symlinks, under allowed roots), enforces size
  caps, detects MIME from extension, and produces Graph `fileAttachment`
  objects. Exports `buildAttachments`, `AttachmentError`, `detectMime`,
  `getAllowedRoots`, `DEFAULT_MAX_TOTAL_BYTES`.
- **Tests**: `server/tests/build-attachments.test.js` (22 unit tests covering
  validation, MIME map, and payload shape) plus 4 integration tests in
  `server/tests/email.test.js` covering `mail.send` / `mail.draft` wiring,
  allowlist enforcement, and backward compatibility when the param is omitted.

### Added — runtime input validation

- **`utils/validate-input.js`** — Ajv-based runtime validation of tool arguments
  against each tool's `inputSchema`, applied at the server boundary before
  handlers run.
  - Schemas compiled once at startup; compile failures surface before first call.
  - Validation errors returned as `McpError(InvalidParams)` with a path-annotated
    message so the LLM can self-correct.
  - Scalar-to-array coercion enabled (`coerceTypes: 'array'`) to match existing
    handler tolerance (e.g. `to: "alice@x.com"` → `to: ["alice@x.com"]`).
- **New dependencies**: `ajv ^8.17.1`, `ajv-formats ^3.0.1`.

### Changed

- `serializeTeams` now prefers `block.rawHtml` over escaped plain text when available — preserves inline formatting in Teams output.
- `escapeHtml` preserves `<at id="N">...</at>` mention markers via placeholder substitution.
- `teams_chat.mentions` parameter description expanded (see `server/teams/consolidated/index.js`) to explicitly warn that bolding a name is not a mention — MCP consumers must pass a `mentions` array entry with an AAD user id, matched by `<at id="N">` tags in content, or the "tag" silently fails. Also documents the edit-vs-notify rule: `update_message` preserves mentions if re-passed but never re-triggers notifications. New platform-fact reference: `server/docs/TEAMS-MENTIONS.md`.

### Docs

- **Venue booking reference** — new platform-fact doc `server/docs/CALENDAR-VENUES.md` covering how to actually reserve a physical room via `calendar.create`. Setting the `location` field reserves nothing; the room's resource mailbox must be passed as an attendee for Exchange to auto-accept/decline and block the room's calendar. Covers: the `location`-vs-attendee trap, discovering a room's resource email, auto-response timing (5–15s, via mail, not in the create response), recovery when a room declines (delete+recreate, not update — the update path silently drops attendees), and `findMeetingTimes` caveats when rooms are in the attendee list.

### Removed

- Silent markdown stripping (`stripMarkdown()`, `containsMarkdown()` exports from PR #1). Replaced with the warning approach above. Agents that silently stripped markdown should now either pass HTML directly or expect the warning log.

## v1.0.0 — Initial OSS Release

**Released:** 2026-04-11  
**Base:** [hvkshetry/office-365-mcp-server](https://github.com/hvkshetry/office-365-mcp-server)

### Added (vs upstream)

- **Safety hooks** (`hooks/`): credential guard, pre-tool-use blocker, post-tool-use audit log for Claude Code sessions
- **Outbound format discipline**: `server/utils/outbound-format.js` — structured sign-off injection, HTML formatting for email replies and Teams messages
- **OUTBOUND_SIGN_OFF env control**: env-configurable sign-off; set to empty string for clean-pipe mode (no sign-off appended)
- **Runtime verification**: `npm run runtime:info` returns live fingerprint (version, commit, branch, dirty flag, PID, start time, entrypoint)
- **Post-restart smoke test**: `npm run smoke:live-format` validates live formatting behavior against real M365 targets
- **Operational security docs**: RULES.md, SECURITY.md, SETUP-GUIDE.md
- **Consolidated tool architecture**: operation-based routing reduces tool sprawl

### Changed (vs upstream)

- Sign-off constants extracted from individual Teams modules → centralized `DEFAULT_SIGN_OFF` in `outbound-format.js`
- CSS class `prody-reply-block` → `mcp-reply-block` (email HTML reply wrapper)
- Clone URLs updated to `Doot-Workspaces/grounded-mcp`
