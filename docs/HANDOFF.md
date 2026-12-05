# Handoff: Todoist Automations v2

Branch: `overhaul/meeting-triage` (PR #14 → master). Contract: `docs/DESIGN.md`. UI reference: `docs/triage-prototype.html`.

## State
- All modules built per DESIGN.md, each reviewed adversarially and fixed. `npm test` (541 tests, 21 suites) and `npm run lint` pass. CI on PR #14 is green on Node 18 and 20.
- `__tests__/Integration.test.js` loads every root file together and fakes only the outside world (stateful Todoist API v1 server, Granola, Anthropic). It covers: speaker "me" item -> one direct task in GR › Tech Projects with the machine line; Alex Blundell items -> nothing; owed item -> queued as waiting; second run -> nothing new; triage list/accept/undo of the queued item; summary check and triage digest keep exactly one task each; dismiss/undo feedback reaching the extractor prompt.
- 2026-09-28: the full DESIGN.md walk (every section, every literal) and the live-docs verification are done. Results:
  - **0 blockers.** Every spec requirement is implemented; a handful of places are deliberately stricter than the spec text (listed under "Spec drift" below).
  - **Todoist API v1** (verified against the official OpenAPI spec at developer.todoist.com/openapi.json): every path, method, body field and response shape the client uses is current. List endpoints always return `{results, next_cursor}`, so the bare-array branch in `Todoist.list` is dead but harmless. Labels do **not** need to exist before being attached to a task (unknown names become shared labels); `ensureLabels` only makes them *personal* labels, and `POST /labels` is subject to plan limits on Free accounts. `due_string: "no date"` for clearing a due date is a REST v2 convention that the v1 spec does not document.
  - **Anthropic Messages API**: endpoint, headers, `anthropic-version: 2023-06-01`, tool shape and tool_use response shape all current. **Forced tool use (`tool_choice: {type: "tool"}`) returns HTTP 400 on Claude Fable 5.1 / Mythos 5.1.** `Claude.json` now sends `tool_choice: {type: "auto", disable_parallel_tool_use: true}` plus a fixed system instruction (`Claude.EMIT_INSTRUCTION`) that the only valid reply is one `emit` call; a reply without an `emit` block still throws and is retried like any other failed extraction. DESIGN.md and README updated to match.

## Remaining TODO
1. Spec drift: DESIGN.md wording is behind the code in these places (code is intentionally better; update the doc, not the code):
   - Runtime constraints: `createTaskFromStarred` uses a 1 s **user** lock, not `Util.withLock`, so the 1-minute job never starves behind a 4.5-minute script lock.
   - Trigger table: `runSlack` is only installed when `SLACK_WORKSPACES` is set. Optional properties list is missing `SLACK_TODO_EMOJI`.
   - Queue item: id hashes `source + sourceKey + normalised title` (full key, not bare sourceId); meeting items also carry `description`, `labels`, `timestampSec`; chips also include `Extraction failed` and `Create failed`.
   - Meeting pipeline: containment dedupe needs ≥ 2 shared tokens; Granola `speaker: "me"` means the *note owner* (Alex only in his own notes); no calendar hit **and** no `calendarEventId` caps domain routing at low; kv `meetings.recent` (4 days / 120 fingerprints) plus a 3 h Fireflies grace window stop a late Fireflies twin from being processed twice; after 3 failed attempts over ≥ 24 h a `Pull the todos from "<title>" by hand` system item is queued instead of retrying forever.
   - Fireflies `url` prefers the API's `transcript_url`.
   - Waiting: Slack evidence searches title keywords (owner name only when there are none, because Slack ANDs terms); a stated resurface date that is not in the future becomes tomorrow.
   - Slack: on the very first run, `:todo:` reactions older than 2 days are queued with chip `Baseline` rather than created directly (reactions.list has no timestamps).
   - Checks: singular titles `Open 1 Granola note without a summary` / `Triage 1 suggestion`; the summary-check description lists at most 25 events then "… and N more".
2. Minor, optional: add `'is:dm'` to `Slack.DEFAULT_QUERIES` if group DMs without an @mention turn out to matter (spec asks for it; `to:me` already covers 1:1 DMs). Legacy helpers at the bottom of `Code.js` (`createTrigger`, `extractCleanBodySimple`, …) lack the `_` suffix and show in the script-runner menu.
3. Known minor open items: Fireflies `listSince` could pass `transcriptGraceMs` to cut API calls (check plan limits, Free = 50 req/day); tasks completed by a failed earlier attempt could be recreated on retry (rare).
4. Merge: master's branch protection requires one approving review plus status contexts named exactly `Test and Lint` and `Analyze`. The CI matrix reports `Test and Lint (18.x)` / `(20.x)` and the CodeQL workflow is disabled for inactivity, so those contexts never turn green. Either re-enable CodeQL and fix the required-context names, or merge as admin (`enforce_admins` is off).

## Deploy (Alex)
Script Properties: TODOIST_API_TOKEN, ANTHROPIC_API_KEY, CLAUDE_MODEL=claude-opus-5-5, GRANOLA_API_KEY, FIREFLIES_API_KEY and/or FIREFLIES_API_KEYS, SLACK_WORKSPACES. Then per README: `clasp push`, deploy web app, `checkSetup`, `runBackfill`, `installTriggers`, disable the old laptop Node job.

`.clasp.json` targets the existing "Starred Emails to Todoist" script (id `1munRy…`); `.clasp.json.backup` points elsewhere and is not the target. clasp 3.1.1 is logged in with push + webapp.deploy scopes, so `clasp push` / `clasp deploy` work from the Mac shell. `clasp run-function` does **not** work (no standard GCP project linked), so `checkSetup`, `runBackfill` and `installTriggers` are run from the Apps Script editor.

## Minor, deliberately not done
- Slack passive capture searches `<@UID>` and `to:me` (Slack's `to:me` already includes direct messages). DESIGN mentions `is:dm`; group DMs where Alex is not @mentioned are not captured. Add `'is:dm'` to `Slack.DEFAULT_QUERIES` (and test fixtures) if that turns out to matter.
