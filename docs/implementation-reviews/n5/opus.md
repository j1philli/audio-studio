# N5 cumulative review — Opus

Reviewer: Opus (independent; I did not read any other N5 reviewer report).
Scope: the whole cumulative project (N4 staged plus N5 unstaged/new). I read `studio/AGENTS.md`,
`docs/EXECUTION-ROADMAP.md`, `n4/resolution.md`, `n5/gate.md`, the N5 diff, and the relevant
cumulative code in `studio/{app.ts,model.ts,review.ts,workspace.ts,navigation.ts,app.contract}`
and `service/{server.ts,production.ts}`. I also read the new tests and fixture and the three N5
captures.

## Verdict

**N5 is not closable yet.** One defect in the core N5 promise, uncertain-delivery
reconciliation, is confirmed by execution. Separately, both full native runs were still unfinished
when I wrote this.

- **Frozen source:** all 85 files in `.tools/n5-source.json` match their SHA-256 hashes, so
  nothing changed during review.
- **Unit tests and types, rerun by me:** `bun test service` gave 79 passed, 0 failed, 545
  assertions. `tsc --noEmit` exited 0.
- **Native runs at 10:01 CST, both still running, not counted as green:**
  - `.tools/n5-all-mac.log` had passed only its first files. It had started `audition.test.contract`.
  - `.tools/n5-verify-ios.log` had only its start banner.
- **Focused native evidence, read as complete:**
  - The four-workflow `reviewflow` suite passed on Mac and iPhone (4/4 each).
  - The native Send preflight test passed 1/1 on Mac and iPhone.
- **Contract:** the only compiler output is the old `tamber-unreachable` accent-colour warning.

N5 delivers a lot: note pages you can link to, receipts that never change, a frozen package
before Send, history with real parent links, and the native sheets. The data-layer design is
mostly sound: lock ordering, ID checks on Send, `pending.attempted` guarding discard, and late
replies tied to the screen that started them. My main objection is that "uncertain delivery" is
too broad. It locks users out in cases where the app knows for certain that nothing was
delivered.

---

## P1 — Defects to fix before N5 closes

### P1-1. A definitive rejection permanently blocks review delivery for that episode (confirmed)

**Where:**
- `studio/app.ts:131-145` (`sendReviewPackage`)
- `studio/app.ts:75-81` (`api`)
- `studio/app.ts` `discardReview`
- `studio/app.contract:2047` (Discard is hidden when attempted)

**What happens:**
1. `sendReviewPackage` sets `attempted:true` before it calls `api()`.
2. `api()` throws on any non-OK response.
3. After that, `discardReview` refuses ("This package may have arrived…") and the UI hides
   Discard.
4. `prepareReview` returns the existing pending package (`if(review.pending)return review`).

So if the service gives a definitive answer, the user can never send this episode's review
again. A definitive answer is any HTTP response the service processed and rejected:
- the episode is gone,
- a zod validation failure,
- "This delivery ID belongs to a different review package",
- "Review note version conflict",
- a schema change after a service update.

The feedback write in `service/production.ts:142-157` is one SQLite transaction. A JSON 4xx
from this service therefore proves nothing was stored, so "may have arrived" is false in these
cases. Note that the app's own acknowledgement error says "Retry it after updating the service".
After a service update the retry is exactly what will hit "different review package".

**Execution evidence:** a scratch probe in `/tmp`, run with repo code and no repo edits. A mock
service returned `400 {"error":"Error: Episode not found."}`:
- Send returned `ok:false`.
- Discard returned `ok:false`, "This package may have arrived. Retry it before preparing a
  replacement."
- After a new capture, `prepareReview` still returned the old 1-note package. Two markers
  existed, and the new note can never be included.

**Fix (small, local):**
- Classify the outcome in `api()`/`sendReviewPackage`:
  - **No request made**, or a **JSON 4xx from this service** → clear `attempted`, keep the
    package, and let the user either Discard or Retry.
  - **Network error, timeout, non-JSON body or 5xx** → stay uncertain, as now.
- Better: have the service return a machine code (`{code:"rejected"|"conflict"|"not_found"}`)
  and a proper 404 for a missing episode. Today `server.ts:277-278` maps every exception to 400,
  so 400 also covers unexpected internal failures.
- For the remaining truly uncertain state, add an escape hatch: "Check delivery". This is a GET
  of the episode's deliveries filtered by `deliveryId`. It turns "may have arrived" into a known
  answer instead of an infinite Retry.

### P1-2. A missing pairing token marks the package "may have arrived" before any request (confirmed)

**Where:** the same code path. `attempted:true` is written under the lock first. Only then does
`api()` check credentials and throw "Enter the pairing token from your generation service."
before `fetch`.

**Evidence:** same probe, empty token and empty secret store:
- Send returned `ok:false` with the token message.
- `pendingAttempted` then became `true`.
- Discard was refused.

The preflight screen then shows "This package may already have arrived. Retry reconciles this
exact version", which is false. Nothing left the device. Once a token is entered, Retry recovers,
so this is less severe than P1-1. It still breaks the "exact, honest delivery state" claim, and a
first-time user will hit it.

**Fix:** resolve the credential and endpoint first, and set `attempted` immediately before
`fetch`. Better still, write `attempted` in the same function that makes the request.

### Tests that should have caught P1-1 and P1-2

`service/preflight.test.ts` covers only the 503 "lost response" case. Add:
1. Missing token → not attempted → discardable.
2. 4xx JSON rejection → not attempted → discardable, and the next prepare includes new notes.
3. Non-JSON 502 → attempted.
4. "Different review package" → a defined recovery path.

---

## P2 — Real defects or risks with feasible fixes

### P2-1. Every edit in history is labelled a "Branch"

**Where:** `app.contract` revision detail.

The detail screen says `Branch from revision ${h.parent}` for every non-original state. The Mac
capture `navigation-n5-history-mac.png` shows "Branch from revision 0" for a plain linear edit.
That is false: it makes branches look common and hides the real ones.

**Fix:** show "Branch" only when the parent has more than one child, or when the parent is not
the chronologically previous state. Otherwise use "After revision N".

### P2-2. "Earlier state / Later state" walks creation order, not the history graph

**Where:** `historyEntries` builds `previousId`/`nextId` from `doc.states` array order.

After restoring and branching, "Later state" from revision 2 jumps to a sibling branch that never
followed it. N5's selling point is that parent relationships are preserved, so the traversal
should use them:
- Parent / children ("Came from", "Continues to…").
- If chronological stepping stays, keep it as a separate, labelled option.

### P2-3. Context audition plays only the after-state; you cannot hear the edit itself

**Where:** `buildAudition` `kind==='history'` plays `snapshot.project` over `[focus.start-2, focus.end+2]`.

To judge a gain change or a take swap you need the before and after audio in the same window. The
data is already there: `parent` and the focus range.

**Feasible N5-sized fix:** a "Before / After" toggle on the revision detail.
- Build `windowPlan(parentSnapshot, start, end)` with the same window.
- Reuse the N4 A/B focus-offset carry-over so switching keeps the position.

This is the single most distinctive audio interaction available here. Without it, the history
screen is a list of labels with a play button.

### P2-4. The affected range is a crude envelope

**Where:** `model.ts` `affectedRange`, which mixes before-timeline and after-timeline coordinates
into one min/max.

- **Moving a clip** from 10 s to 50 s gives a 10–52 s "moment".
- **Ripple edits and mute toggles** cover the episode tail or every clip of the speaker.

So "Listen around this edit" can be a minute or more of audio. Suggestions:
- Store a list of changed spans, capped at a few, in after-timeline coordinates.
- Let context audition cycle through the spans, or play the first span plus N seconds.
- At minimum, clamp context playback to something like 20 s around `focus.start`, and say so.

### P2-5. Full-snapshot history grows without limit (pre-existing; N5 makes it central)

Every `commit` appends a full `Project`, and `writeDocument` rewrites the whole JSON on every
edit. `commit` also does `Math.max(0,...doc.states.flatMap(...segments))`.

- **Measured:** in Bun/JSC the spread overflows at about 1M arguments ("Maximum call stack size
  exceeded"). 2000 clips × 500 states reaches that.
- **Before that limit:** the document is hundreds of MB, rewritten per gain nudge.

N5 now promises that "later states and abandoned branches remain available", which makes this
the long-term data path.

**Fix now:**
- Persist a `nextClipId` counter in `Document`. This removes the O(states×clips) spread.
- Track the size of the history document.

**Later (N6 quality gate):** structural sharing or delta snapshots.

### P2-6. Delivery packages and receipts grow without limit

**Where:** `stageReview` includes every note that is not deleted, plus every deleted note that was
ever delivered. Each receipt stores the full `snapshot`.

- review.json grows roughly with sends × notes, and reference text can be up to 100 kB per
  reference.
- The service caps `notes` at 1000. Once tombstones and live notes pass 1000, Send fails with a
  400, which via P1-1 is a permanent block.

**Fix:**
- Send only notes whose version changed since the last acknowledged receipt (a delta).
- Store receipts as `{id, version}` plus the content of the changed notes only.
- Enforce a client-side note cap with a clear message.

### P2-7. Smaller UI and controller issues

- **Note detail range:** when the range has zero length, the screen shows "0:00.000 – 0:00.000"
  and the editor header shows "0:00 – 0:00" (iPhone and Mac captures). Show a single "at 0:00.000"
  when `end==at`.
- **"Delete note":** on Mac it is a full-width neutral bar styled like a primary action, with no
  destructive treatment or confirmation. Undo exists only from the outbox (`restoreNote`), not
  from where the deletion happened. Offer "Undo" in the note-unavailable state that follows.
- **Revision detail "Listen before restoring":** it is not disabled while
  `pending(previewParked)`/`pending(auditionPlanned)`. The history list version is. Make them
  consistent.
- **Revision detail checkbox (Mac capture):** the checkbox sits centred and apart from its
  label. The label's text also flips between two meanings while the checkbox stays the same.
  Use a two-option segmented control ("Around edit | Whole revision").
- **`restoreEdit` dead code:** it computes `location` and `nextSeek` and never uses them. Either
  restore the parked position the same way `useTake` does, or delete the lets.

---

## Test and evidence objections

1. **Native Send is outside the default suites.**
   - The native Send/receipt test is generated into `studio/tools/` from a template and has been
     deleted again (it is not present now).
   - It needs a hand-started server on fixed port 4318.
   - Neither `n5-all-mac` nor `verify ios` will run it.
   - So the riskiest N5 flow has no regression coverage after today. Make it a permanent suite
     that starts its own fixture on an ephemeral port, or at least record the exact command in
     the gate and in VALIDATION.md.
2. **The history workflow does not prove the window.**
   - It asserts only `auditionWindowStart` in [3,4].
   - Not covered: window end, that the after-state is what plays, the full-revision toggle, or
     audition of an abandoned branch.
   - Add a check on `auditionFocusEnd`/duration and one toggle.
3. **Note traversal gaps.**
   - Not covered: deleting the addressed note, then a cold reopen showing `note-unavailable`.
   - Not covered: Previous hidden on the first note and Next hidden on the last.
   - Not covered: traversal while a reference audition is playing (it should end the audition).
4. **Receipt audition after the asset is gone is untested.** Example: a downloaded take later
   evicted. The current code returns the generic "unavailable on this device" message. Assert it.
5. **The preflight data test uses a 503 "lost response"**, which correctly counts as uncertain.
   There is no test for definitive outcomes (see P1). The test names claim "uncertain packages
   must reconcile" but nothing exercises a reconciliation path that cannot succeed.
6. **Evidence screenshots:** `navigation-n5-history-mac.png` shows the mislabel (P2-1) and the
   detached checkbox (P2-7). They show composition, not correctness. There is no iPhone history
   capture or receipt capture.

---

## Audio-domain design feedback

N5 makes review notes navigable records, but the screens are still forms about audio rather than
places where you work with audio. To make the product distinctive:

- **The note page should show the moment.** Add a small waveform strip of the clip with the
  note's range highlighted and a playhead. Today it is text plus "Hear captured mix" and "Locate".
  The data (bins, reference ranges) already exists in `workspace.clips`.
- **Compare against the captured reference.** "Hear captured mix" vs "hear now" with the same
  window and position carry-over (N4 A/B) is the core loop of a review tool: "did my fix address
  this note?" Notes already mark "Changed since sent"; let them mark "Heard after fix".
- **The history detail should have before/after** (P2-3), and the list could show a mini
  timeline track of affected spans per revision. Then the history reads as edits to the audio,
  not a changelog.
- **The receipt is a strong concept** (an exact, immutable record with the delivered mix you can
  still play back). Surface it in the note page as well ("Delivered as v2 in package 3 · hear
  what the agent heard").
- **Outline:** sorted script search is useful. Show each line's note count and Fix/Praise badges
  so the outline doubles as a review map.

---

## Future scope vs current defects

These are **not** counted as N5 defects:
- wide Mac library/score/detail composition (the Mac captures show much unused space);
- keyboard and final accessibility;
- packaging;
- provider and assistant/universal MCP depth;
- cloud/offline conflicts;
- pronunciation and music;
- the SDK Rust `atomic_try_update` clean build;
- physical output-latency measurement.

The service, MCP, worker and deployment code did not change in N5; I found nothing new there
except the error-status coarseness noted in P1-1.

The P1 items, P2-1 and P2-2 are defects in features N5 claims to have delivered. P2-3 and P2-4
are the gap between "contextual history" as claimed and as it sounds in use.

## Required to close N5

1. Fix P1-1 and P1-2 and add the four data tests listed under P1.
2. Fix the history labelling and traversal (P2-1, P2-2).
3. Both full native reports (`n5-all-mac`, `n5-verify-ios`) must complete green and be read,
   including runtime and layout findings.
4. Make the native Send workflow reproducible in regression (objection 1).

No UI was driven, no native build run, no provider/deployment/secret touched, and no app, service
or test file was changed. My only write is this report, plus a throwaway probe in `/tmp/n5opus`.
