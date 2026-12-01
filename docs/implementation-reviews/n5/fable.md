# N5 cumulative review — Fable

Reviewed fingerprint `5edb8287dbedf8267f527c9c93480f3b9fc8e1c103e19a6c2b9a48d4531e5c4e`. I recomputed
SHA-256 for all 85 files in `.tools/n5-source.json`: 0 mismatches, and the sorted-JSON digest
reproduces the gate's fingerprint. I reran `bun test service` (79 pass, 545 expect, 18 files) and
`tsc --noEmit` (clean). I read the whole app (`app.contract` end to end, `app.ts`, `model.ts`,
`review.ts`, `workspace.ts`, `audition.ts`, `navigation.ts`, `listening.ts`, `takes.ts`,
`arrangement.ts`, `production.ts`, `script.ts`), the three Swift modules, the service
(`server.ts`, `production.ts` feedback path, `takes.ts`, `store.ts`, `worker.ts`), every N5 test
and log, the N4 resolution, the fixture helper, deployment files and the three N5 captures. I ran
one throwaway probe script against the data layer (no files in the repo changed). I did not drive
UI, build, contact any service, read other N5 reports, or touch app/service/test files.

## Verdict

The N5 design is right and the data layer is careful: a frozen preflight package under the
project/review locks, monotonic delivery ids, server-side idempotent receipts keyed by
(episode, client, delivery), immutable receipt snapshots that audition through `referencePlan`,
real `parent`/`focus` on every snapshot, and replace-in-place note/revision traversal with
neighbor ids computed once in `workspace.ts`/`model.ts`. The four offline workflows and the
mocked native Send pass on both hosts, and I could reproduce the unit/type evidence.

N5 is **not closable on the current frozen sources**:

| Gate claim | What the evidence says |
|---|---|
| Full Mac regression running | `.tools/n5-all-mac.log` has reached the end of all six files: **45 ok, 1 FAIL, 1 iPhone-only skip**. `continuity.test.contract:87` fails ("transport-notice" absent). This test passed in N4's final run (`n4-final-all-mac.log:39`). |
| Strict iPhone verify running | `.tools/n5-verify-ios.log` is still two header lines. Not counted. The same continuity test is in its suite, so it will almost certainly fail the same way. |
| Offline suite passes on both hosts | True for the four *new* workflows. The *edited* existing tests (`continuity` lines 64–70, `app.test.contract` import/range edits) were never run to completion before the gate opened — the same gap I flagged in N4. |

The failure is not a flaky test. It is a user-facing N5 regression (B1 below).

## Blockers

### B1. A failed import permanently hides every later transport notice (confirmed by log and code)

N4 sent imports through the shared `saved` mutation, so the next save replaced the error. N5 gives
import its own `recordingImported` mutation (`app.contract` ~line 487) and derives
`importError` from it with no expiry (`app.contract` ~line 713: cleared only while pending or
when `importingOwner != project.src`). `transportError` ranks it above `saveError`, and
`ListeningBar` shows the notice only `else if` there is no error (`app.contract` ~line 2680).
Result on the frozen build: after one bad import on an episode, the "Fix saved…"/"Praise
saved…" confirmation never appears in the transport again for that episode, nor "Preparing
preview…" or "Episode parked at…". That is exactly what `continuity:87` catches after the
corrupt-import step at line 64–72.

Fix (small, contract only): make the transport show the most recent event rather than "any error
wins". Minimal version: in `afterSaved` under `if markingNote`, set `importingOwner = ""` (and
`previewError = ""`), and do the same in `beginPreview`. Cleaner version: keep an event sequence
(`state errorSeq`, `state noticeSeq`, incremented where each is set) and pass
`error=(errorSeq > noticeSeq ? transportError : "")` to `ListeningBar`. Keep line 72's expectation
(the import error stays visible while browsing to Shows) — the test's intent is right.
Because this is a source edit, N5 needs a new fingerprint and complete reruns on both hosts.

### B2. Edited tests must be run before the gate opens

`continuity.test.contract` and `app.test.contract` were edited for the import/range sheets and only
the new `reviewflow.test.contract` was run in isolation before freezing. The resolution should
require: every test file touched in a slice is run on both hosts on the frozen sources before the
cumulative runs start. This is the second milestone in a row where the full run was the first
execution of an edited test.

## Defects in implemented N5 scope

### D1. A send that never left the device still locks the package as "may have arrived"

`sendReviewPackage` writes `attempted:true` before `api()` resolves the credential or builds the
URL (`app.ts:137–142`). My probe: `sendPreparedReview` with no token → "Enter the pairing token",
`pendingAttempted == true`, and `discardReview` then refuses with "This package may have arrived".
An invalid endpoint gives `fetch() URL is invalid` with the same result. These are provably
un-attempted. The user can still fix the token and retry, but can no longer discard, and cannot
include new notes until the stuck package is delivered. Fix: resolve `credential` and construct the
`URL` first (throw without touching `pending`), then mark attempted immediately before `fetch`.
Only network/response errors after that point should be uncertain. Add a unit case to
`preflight.test.ts` for both pre-network failures asserting `pendingAttempted == false`.

### D2. Stale send results leak into the next preflight and the outbox

`reviewResult` (`app.contract` ~line 711) is derived from the last `reviewSent` reply without any
package scoping, and is rendered in both the outbox (`review-status`) and the send sheet
(`send-result`). After one delivery, the next package's preflight opens already saying
"Notes sent. Marked for agent review."; after a failed attempt the message follows the user into a
later, unrelated package. `reviewDiscarded`'s error is likewise ungated. Fix: show `reviewResult`
only when `sendingId == workspace.pendingId` (error case) or when the receipt `sendingId` exists
and the sheet is for that package; clear `sendingId` in `sendNotes`/`afterReviewPrepared`.

### D3. The import sheet shows the previous attempt's error on reopen

`import-error` in the sheet (`app.contract` ~line 2141) renders `recordingImported.error`
unconditionally. Reopen the sheet after a failed import and the old error is already displayed
before a file is chosen (also across episodes, where `transportError` is gated but the sheet is
not). Same root as B1; fix by keying the displayed error to the current sheet opening
(`importingOwner == importOwner` plus a per-open attempt counter) or clearing in `chooseRecording`.

### D4. The live drag readout was removed without replacement

N5 deleted the `drag-preview` status row ("Move · 0:01.250 – 0:03.000" during a drag) from the
Arrange view (removed at the old `app.contract` ~line 367 in the diff) and nothing replaced it. The
clip label still shows the start while moving, but trim-in/trim-out drags now have no numeric
feedback on either host, and nothing in the gate mentions the change. Restore the row (one line)
or route it through the transport notice.

### D5. Point notes display as a zero-length range

The N5 captures show "0:00.000 – 0:00.000" and "Maya · 0:00 – 0:00" for a Fix captured at the
playhead. `Marker.at == Marker.end` is the point case; show "at 0:00.000" and keep the range form
only when `end > at`. Small, both note screen and `MarkerEditor`.

### D6. Outline sheet has no keyboard toolbar and no empty state

The outline's search input raises the keyboard, which hides the global transport
(`viewport.keyboardHeight == 0` guard), and the sheet does not include `KeyboardDone` like the
range sheet does — no Play/Pause/Done while searching on iPhone. When nothing matches, the list is
simply blank; add "No passages match" text.

## Data, persistence and async safety (reviewed, no change required)

- Lock order is consistent everywhere: project → production → review
  (`stageReview`, `archiveSession`, `guardedReview`, `captureNote`). The second `changeReview` in
  `sendReviewPackage` runs outside the project lock, which is fine because it is keyed by source
  and only replaces a pending whose id still matches.
- Discard cannot race a send: `attempted` is written under both locks before the request is built,
  and `discardReview` runs under the same locks. Prepare while a pending exists returns it
  unchanged (`stageReview` line 123), so two taps cannot create two packages.
- Server idempotency: `production.feedback` returns the stored `created` for a repeated
  (episode, client, deliveryId) with an identical payload and rejects a different payload. The
  client payload is frozen, so a reconciliation retry cannot drift. Zod `.strict()` on notes means
  any future `Marker` field must be added to the schema or every send fails — worth a comment.
- Receipt audition depends on `doc.states` still containing the anchored revision. `restore`
  never drops states and sessions archive the whole document, so this holds on the capturing
  device; a receipt is never shown on another device. Honest "unavailable" paths exist.
- `historyEntries` `previousId`/`nextId` are creation-order neighbors; `parent` is the actual
  branch parent. Verified by probe: restore 0 then edit gives rev 2 with `parent 0`, `prev 1`.
- `affectedRange` is correct for gain/trim/split/remove/import. For mute/solo it spans from the
  speaker's first clip to the last (0–17 s of the 22 s fixture; the whole episode for a 60-minute
  show), so "around this edit" degenerates to nearly the full revision. Acceptable, but label it
  "whole episode" when the range covers most of the duration.
- `viewLocation` correctly excludes `/review/send`, `/range`, `/import`, `/outline`, `/export`,
  `/actions` from bookmarks (unit test present).
- Late replies are owner/route guarded for prepare, send, discard, import pick/confirm and the
  three preview kinds. `afterReviewSent` navigates with the captured `sendingSource`/`sendingId`,
  not the live route, which is right.

## Service, MCP, worker, deployment

No N5 changes beyond the receipt path, which was already in place from N4. The Docker image only
needs `studio/script.ts` from the app, which it copies; `production.ts` and `takes.ts` are the only
service files importing from `studio/`. The native fixture (`tools/native_review_fixture.ts`)
mocks Fish tools and overrides `worker.download`, so no provider or network calls are possible;
it binds 127.0.0.1:4318, which is inside the app's `net.fetch` grant. The generated test lands in
`studio/tools/`, which the default runs do not include (the Mac log ran six files), so the gate's
"outside the default suites" wording is accurate — and it means the cumulative Mac/iPhone runs
contain no Send coverage at all. That is acceptable only while the preflight logs are attached.

## Test objections

- B1/B2: edited tests were not run; the first cumulative run is red.
- No contract test exercises the uncertain-delivery UI: the "Retry" label, the hidden Discard
  button, or the service-503-then-retry-succeeds path end to end. `preflight.test.ts` covers the
  data layer only.
- No test for D1 (pre-network failures) or D2 (result scoping).
- `history.test.ts` covers gain and remove only; add split (range of both halves), mute, import
  and adoption with ripple (the range should extend to the last rippled clip).
- No unit test that `previousId`/`nextId` skip deleted notes; the native test uses two live notes.
- Receipt and revision cold reopen (`/review/receipt/:id`, `/history/:revision`) are only covered
  by `viewLocation`; the native cold-reopen test covers notes only. The "This delivery is
  unavailable" and "This audio revision is unavailable" screens have no test.
- The outline test asserts one match; no case-insensitivity, no empty result.
- Nothing asserts the removed drag readout, which is why D4 went unnoticed.
- `listening.test.ts` and `native-production.test.ts` duplicate the same `sendReview` helper;
  move it to one shared test helper.

## Audio-domain design feedback

Evidence: `navigation-n5-note-iphone.png`, `navigation-n5-note-mac.png`,
`navigation-n5-history-mac.png`, plus the contract.

- **U1. The time machine should compare, not just play.** A revision screen with `parent` and an
  affected range is one step from the interaction people actually want: hear the moment before and
  after the edit at the same position. `buildAudition` already builds a windowed plan from any
  snapshot; add a parent/this toggle that reuses the same `windowStart` so the playhead carries
  across, exactly as N4's A/B does for takes. Until then "Listen around this edit" plays only the
  result, and the user has to remember what it replaced.
- **U2. Traversal controls belong in the navigation bar.** On iPhone the Previous/Next note buttons
  sit below the editor and above Delete; Mail-style up/down chevrons in the bar (and
  Earlier/Later on the revision screen) would make replace-in-place feel native and keep the
  editor focused. Same for "Hear captured mix" as a bar action.
- **U3. The note screen has no picture of the moment.** It shows times, quote and actions but no
  waveform strip with the captured range and the 0.75 s/1.25 s audition window. The clip path is
  already in `workspace.clips`; a 44 pt strip with the range highlighted would make "Hear
  captured mix" legible before pressing it.
- **U4. Preflight should show what changed.** The send sheet lists notes but not which are new,
  updated or withdrawn since the last delivery. `noteStatus` already computes this; render a
  New/Updated/Withdrawn/Unchanged tag per note, and the package summary as "2 new · 1 updated ·
  1 withdrawn".
- **U5. Back from a timeline diamond lands in the outbox.** `follow` always parents a note under
  Review. From the Arrange ruler that means Back does not return to the timeline the user was
  editing. Either push the note directly over the home route when opened from a marker, or keep
  the current parent and add "Locate in episode" prominence. Decide deliberately; the current
  behavior surprises.
- **U6. Mac composition** (acknowledged N6): both Mac captures are a 42 rem column centered in
  1440 pt with the score hidden; the history checkbox renders as a bare control above its label.
  Use a labeled toggle row now, and plan the N6 split (history list left, revision detail plus
  comparison waveform right).
- **U7. History list "Listen" silently uses the hidden context preference.** The list row has
  no indicator that it will play "around this edit" versus the full revision; only the detail
  screen has the toggle. Show the mode in the row label.

## Future scope (not defects)

Wide Mac library/score/detail, comparison waveforms, keyboard/menus, accessibility polish and
packaging (N6); providers, assistant/universal MCP, cloud/offline conflict audition,
pronunciation, music; storage lifecycle for normalized caches/mixes/take assets; the
clean-workspace SDK `atomic_try_update` failure and physical output-latency measurement remain
tracked quality gates and are not claimed here.

## Required before N5 closes

1. B1: fix the transport error/notice precedence, then refreeze and rerun the full Mac suite and
   a strict iPhone verify on the new sources; both must finish green and be read in full.
2. D1 and D2 with unit coverage; D3/D4/D5 are small contract edits that should ride the same
   refreeze.
3. B2 as a process rule in the resolution: edited test files run on both hosts before the gate.
4. U1 is the one design item I would pull into N5 if the schedule allows, because the data
   already supports it; the rest can wait for N6.
