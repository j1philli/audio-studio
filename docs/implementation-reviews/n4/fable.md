# N4 cumulative review — Fable

Reviewed fingerprint `e8e05bcf141d50101baa3a135e31eb76ee5c436d2a8236d17cb8a619d56b23c3`. I recomputed
SHA-256 for all 14 files in `.tools/navigation-n4-source.json`: 0 mismatches. I reran
`bun test service` (74 pass, 474 expect, 16 files) and `tsc --noEmit` (clean). I read the whole
app (`app.contract`, `app.ts`, `audition.ts`, `model.ts`, `review.ts`, `takes.ts`, `listening.ts`,
`navigation.ts`, the three Swift modules, `tools/audio-test/main.swift`), the service
(`server.ts`, `worker.ts`, `fish.ts`, `store.ts`, `production.ts`), deployment files, every N4 log,
the finished iPhone verify report and its findings file, and the Mac/iPhone captures. I did not
drive native UI, build, contact any service or read the other N4 reports.

## Verdict

N4's core idea is right and the data/native design is sound: one `StudioLiveAudio` owner,
plans built from immutable assets and validated on both sides, exact consumed-frame park and
return, intent tickets, and a real captured-mix reconstruction. The unit layer is solid.

N4 is **not closable yet**. The gate's verification claims undercount what the logs show:

| Gate claim | What the evidence says |
|---|---|
| Full Mac found one old test | `navigation-n4-all-mac.log`: **3 failures** in 2 files (take test; continuity "one transport…" and "a muted moment…") |
| Read the iPhone report | It finished at 04:08: **37 passed, 4 failed, 6 findings; "10 problems"**. Not clean |
| Corrected take test passes separately | True, on Mac only (`navigation-n4-take-regression-mac.log`); never rerun on iPhone |
| Continuity line 38 corrected | Corrected in the frozen file (`expect enabled "play"`), **never rerun** on either host |
| — | The frozen `continuity.test.contract:136` contradicts frozen `workspace.ts` and fails on both hosts |
| — | The iPhone-only "volume gesture" failure (`tap #234 outside the viewport`) is unexplained and passed in N3 |
| — | 6 `analyze-read-after-assign` compiler warnings, all introduced by N4, count as verify findings |

Plus the already-confirmed native same-source rewind, which is broader than the gate states.

## Blockers and current defects

### B1. Same-source structural rebuild rewinds to the last explicit seek target (confirmed, native)

`LiveAudio.swift:171` sets `lastSeek = -1` on every structural rebuild, including the same source.
The next `transport` with an unchanged seek counter takes the `seek != lastSeek` branch
(`LiveAudio.swift:192-193`) and resets to the UI's cached `at` target. The gate's probe shows
`0.375…` → `0.0`. User-facing breadth, which the gate does not state: **every structural change
to the playing episode** (split, duplicate, remove, trim via drag, undo, redo, Restore, adoption
without a prior park) reconfigures the same source and jumps the playhead back to wherever the
user last explicitly sought, not where they are. Only `afterSaved`'s timing branch works around it
by re-seeking to `at` (`app.contract` ~1433). Undo/redo/restore do not (`app.contract:1218-1230`).

Fix (native, small): reset `lastSeek` only when the owner changes:
`if self.source != source { lastSeek = -1 }` inside the else branch, keeping the preserved
`position` path for the same source. Different owners still take the first explicit seek
(audition → episode return relies on this and keeps working). Add the probe to
`tools/audio-test/main.swift` as a permanent check: configure, transport seek=1 at=0.375,
configure same source with a changed duration, transport seek=1 again, expect `at == 0.375`.

### B2. iPhone full verify is red; two frozen tests fail on both hosts

- `continuity.test.contract:136` asserts `referenceAvailable == false` for a silence note.
  N4's `workspace.ts` deliberately reports `!!m.anchor`, so silence captures are now auditionable.
  Decide one: keep the behavior and update the test to assert the heard mix is silent
  (every plan clip gain 0, which `referencePlan` already guarantees for the captured listening
  state), or hide the button for anchors with zero references. I prefer keeping it, but then the
  button label needs to say what it will play (see U3).
- `continuity.test.contract:38` was corrected in the frozen source and has no passing run anywhere.
- `app.test.contract:427` ("volume gesture… direction opens in Takes") fails only on iPhone:
  `tap "compare-takes"` is outside the viewport after typing into the direction field. N3's strict
  iPhone run passed this test, so it is regression-shaped. Nothing in the diff obviously moves
  that button; reproduce on the simulator before closing. If it is keyboard/scroll ordering, the
  app should reveal the Inspector's action row after the direction textarea commits, as
  `revealTakes` already does for comparison.
- Rerun the full iPhone verify on the corrected sources and attach a clean report. The current
  one is the only iPhone evidence for N4's third and fourth audition workflows beyond the two
  owner tests.

### B3. Six `analyze-read-after-assign` warnings introduced by N4

`app.contract:823, 948, 949, 1012, 1229, 1414` plus one more, all from calling `leavePreview()`
and then reading `at`, `seekRequest` or `transportTicket` in the caller. Because reads see the
starting snapshot and both writers compute `old + 1`, the counters still change once and the
caller's later writes to `at`/`paused` win, so `playPassage`, `restoreEdit` and `useTake` behave
correctly today. But the verify counts them as findings, and the pattern is fragile: the day
`leavePreview` writes something the caller depends on, it silently breaks. Fix per the compiler's
instruction: bind `let next = transportTicket + 1` before the call and pass values, or split
`leavePreview` into a pure "compute return state" plus explicit assignments in each caller.

### D1. Tapping a second candidate while the first is still being prepared drops the request (plausible, not run)

Sequence: Preview A → plan ok → `auditionActive`, `configurePlayback` sends `preparePlayback`
with ticket T1 (first use of a cloud take normalizes the file on the live queue, so this can take
hundreds of ms). The candidate buttons are only disabled by `busyPreview = pending(auditionPlanned)
or pending(previewParked)` (`app.contract:1761`), not `pending(audioPrepared)`, so the user taps
Preview B → `beginPreview` parks with T2 and sends `buildAudition` with T2. The configure reply for
A then lands: `r.source == activeSource` (still A's source) and `r.ticket (T1) != transportTicket
(T2)` → `playbackReset + 1` → `preparePlayback` sets `transportTicket = T3`
(`app.contract:716-720, 734-735`). B's plan reply now fails `r.ticket == transportTicket` in
`afterAuditionPlan` and is discarded. Result: A stays active and paused, `previewIntent` is B,
no error, candidate B never plays. Fix: include `pending(audioPrepared)` in `busyPreview` (the
transport already does), and have `afterAuditionPlan` match on its own ticket state rather than
`transportTicket`. Add a contract test: tap two candidates back to back with `clock data` between,
expect `previewId` to be the second and `auditionActive` true.

### D2. Marker taps during an audition move the episode playhead and Return snaps it back

`pickMarker` (`app.contract:1193-1200`) sets `at`, `seekTarget`, `seekRequest` and
`transportTicket` without leaving the audition. While a captured mix plays, tapping another note
card moves the score playhead, the audio does not follow, and Return then restores `parkedAt`,
discarding the tap. Either call `leavePreview()` first (consistent with `playPassage`,
`restoreEdit`, `visitPassage`) or update `parkedAt` when `auditionActive`.

### D3. Contextual A/B for a split passage fails with an adoption message

`performancePlan` with `context` and a take calls `replaceTake`, which throws "Undo the split or
remove its other pieces before replacing the full performance." (`model.ts:117`). The user only
asked to hear it. Either build the temporary plan without the split guard (it is a non-committing
audition), or map the message to "In-episode comparison needs the whole passage; use Isolated
voice or undo the split." No test covers this.

### D4. Plan metadata the UI never uses

`buildAudition` returns `windowStart`, `focusStart`, `focusEnd` (`audition.ts`, `app.ts`), but the
contract stores only `duration`/`label` (`app.contract:1023-1033`). The audition therefore has no
visual position within the lead-in, no marker for where the swapped take begins, and A→B
comparison cannot keep position (see U1). Not a crash, but the N4 "contextual A/B" promise is
only half delivered without it.

## Test objections

- Four audition contract workflows exist, but none covers: candidate switch during preparation
  (D1), marker tap during audition (D2), Stop pressed while "Preparing preview…" (the
  `previewIntent != ""` branch of `stop`), route change during a *note* audition, or an audition
  whose native configure fails (asset missing after plan validation).
- `service/audition.test.ts` checks ripple math, offsets and validation well. Missing:
  `performancePlan` for a clip at index 0 (lead-in collapses to the clip start), a candidate
  longer than 30 s (window truncation), a split clip (D3), and `referencePlan` when the note's
  revision is on a restored branch.
- `service/audition-owner.test.ts` is good on race guards. It never asserts the *demo* original
  path through history (`doc.states.find` with a renumbered clip id after `commit`).
- Native: the ownership checks use `Thread.sleep(0.15)` for hardware timing; acceptable for now,
  but the rebuild probe lives in `/tmp` and must move into `main.swift` (B1). There is also no
  native check that `gain` without a ticket is still accepted after a higher ticket was seen.
- The continuity silence test (B2) proves the suite is not being run after test edits; the
  resolution must include one full run per host on the final sources, not per-test reruns.

## Audio-domain design and usability

Evidence: `navigation-n4-current-mac.png` (1440×960) and `.exact/verify/ios-t25…png` (402×874).

- **U1. This is sequential A then B, not A/B.** Switching between Current, Original and a
  candidate parks, rebuilds and restarts the window from 0. Real comparison keeps the playhead and
  flips the source. Both plans already share `windowStart` and lead-in; when the new plan's
  `windowStart` equals the active one's, carry `auditionAt` over (seek to
  `min(auditionAt, duration)`) and keep playing. Present it as one segmented control
  `A Current · Original · B <candidate>` beside the transport, with a keyboard shortcut later (N6).
- **U2. No picture of what is playing.** During an audition the only feedback is "Locate ·
  0:00 / 0:11" and "Audition". Show a small lane: lead-in | swapped passage | tail with the
  audition playhead, using the returned focus values (D4). On the Mac capture the candidate card
  is even scrolled out of view while it plays.
- **U3. Vocabulary is inconsistent.** "Preview" on candidate cards, "A · Current edit" without a
  B, "Hear captured mix" for a silent capture, "Stop preview" vs "Return to episode · paused".
  Use one verb (Listen/Hear), label candidates B/C, and for silent captures say "Hear the silence
  that was captured (0.8 s before, 1.2 s after)".
- **U4. Still stacked forms.** The comparison on Mac is a ~600 pt column of buttons, checkbox,
  footnotes and cards centered in 1440 pt with the score hidden. The user's brief is a modern,
  distinctive audio tool; this reads as a settings page. Recommended composition that works on
  both hosts: the passage waveform stays on top with the swap region highlighted; candidates are
  a horizontal strip of compact cards (duration, direction, offline badge, inline Listen/Use);
  ripple and context are two toggles in the strip header; the retake request lives behind a
  disclosure. On iPhone the same strip scrolls horizontally; on Mac N6 can dock it beside the
  score. Both hosts keep every capability.
- **U5. Transport during audition.** The full-width "Return to episode · paused" button is the
  right affordance and reads well at large text. But Stop now means "return" while auditioning and
  "rewind to 0" otherwise; mention it in the notice ("Stop returns to the episode").
- **U6. History audition plays the whole revision from 0:00.** For a 30–60 minute episode that
  is unusable. Audition history from the parked position (window `parkedAt − 2 s` to
  `parkedAt + 20 s`, or the revision's changed region when it can be computed from the diff of
  segments).
- **U7. Marking during an audition is disabled** (`reviewReady` false). That is defensible for
  N4, but the headline workflow is "hear B in context, say Fix/Praise". Record it as the N5/N7
  requirement that notes can reference a candidate asset.
- **U8. Mute/solo during audition are inert**, yet "isolated voice" and "in episode" are the
  only mixes. A listener often wants "in episode, but without the music bed/other voice". Allow
  speaker mute/solo to re-plan the audition rather than being inert.

## Cumulative project notes (not N4-specific, no change required now)

- Service: the console session cookie is the raw pairing token with `SameSite=Lax` and an
  Origin check only when an Origin header is present. Fine for one person pre-GA; swap to a
  derived session id before any multi-user step.
- Service: `queue()` compiles the Ajv schema per request and `fish.use()` opens a new MCP client
  per call. Correct, just slow under load; irrelevant at trial scale.
- Native: `Mix.init` normalizes new sources on the live user-interactive queue; the first audition
  of a cloud take blocks production for the conversion time. Not a defect, but it is why D1 is
  reachable. Consider normalizing in `buildAudition`'s asset check path on the render worker.
- Data: `validatePlan` plus native `resolve` double-guard paths. Good. Allowed assets include every
  history state and cache take, so storage lifecycle (still unimplemented) is the only way a
  validated plan can later fail natively.
- Fresh-SDK bake failure (`atomic_try_update`, Rust 1.97): no app defect, but a clean machine
  cannot build. Track as a release blocker with the pinned toolchain documented in README.
- iPhone hardware, VoiceOver, route change and interruption behavior remain simulator-only claims.

## Future scope (not regressions)

- N5: addressable review/receipt/history routes, replace-in-place traversal, Send preflight,
  precision/import/export/outline sheets, time-machine branches.
- N6: wide Mac library/score/detail composition (U4's Mac docking), native menus, keyboard
  A/B shortcuts, accessibility and release checks, fresh-bake packaging.
- Providers/agents: notes that reference candidate assets (U7), proposals/accept/reject,
  OpenAI/Grok adapters, Fish credits and consent.
- Cloud/offline sync and conflict audition; pronunciation and music work; storage lifecycle for
  normalized caches, mixes and take assets.

## Required before N4 closes

1. B1 native fix plus permanent probe; rerun `navigation-n4-native-audio`.
2. B2: resolve the silence-note test, reproduce and fix the iPhone volume-gesture failure, rerun
   the full suite on Mac and a strict iPhone verify on the final sources.
3. B3: remove the six read-after-assign warnings.
4. D1 and D2 with contract tests; D3 message or behavior; D4 wire focus values into the view.
5. U1 and U2 are the minimum for the gate's "actual contextual A/B" claim to be true.
