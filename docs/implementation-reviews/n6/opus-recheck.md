# N6 cumulative recheck — Opus

Reviewer: Opus. This is an independent full cumulative recheck of the frozen N6 candidate.
I read `recheck-gate.md` first, and for resolution checking I read the initial N6 reports
`opus.md`, `astra.md` and `fable.md` (headings and relevant sections). I did not read any
other `*-recheck.md`. I made no source, test, SDK or deployment changes. I did not build,
drive UI, call providers, read credentials or send feedback. My probes ran only in
`/tmp/opus-n6r`, which imports the frozen modules read-only.

## Verdict

**NOT READY TO CLOSE.** Most of the fixes for the initial findings are real and well done:

- exact-text single flight with write-through;
- envelope separated from Play;
- union-window history;
- lane cap;
- bounded media;
- cookie sessions.

The version-4 history format solves the case it was tested on: same clip set, timing and
gain changes. It does **not** solve the most common structural edits. Every split, remove,
duplicate or import stores a **full** layout. A split-heavy session reproduces the size,
parse-time and heap profile that caused the original native overrun/OOM (R1). Separately,
the strict iPhone verification for this freeze had not finished when I wrote this, and most
UI captures predate the final view source.

## Reproduced by this reviewer

- **Manifest.** `.tools/n6-reviewed-source.json` SHA-256 is
  `8cb052d45a12c8221000e871e07c686bfc183dc834cfd6b8c1289be31cbde673`. All **104/104**
  file hashes match. Source is frozen.
- **Unit and type checks.** `bun test service` gives **108 pass / 0 fail / 1,221
  assertions**, and `tsc --noEmit` exits 0, both with the pinned Bun. The gate's figures are
  correct.
- **`downloadMedia` integrity.** I streamed three chunks through `downloadMedia`, and the
  bytes on disk were identical and in order (`[1..9]`). The success path has no unit test
  today (see T3).
- **Storage probe.** I applied realistic structural edits to the gate's own 60-minute,
  600-clip fixture, with Bun on Apple silicon:

| Scenario | Clips | States | Archive | Full layouts | pack | `JSON.parse` | unpack |
|---|---:|---:|---:|---:|---:|---:|---:|
| Gate mixed fixture (ripple/move/gain/import) | 650 | 501 | 2.2 MB | ~50 | — | — | — |
| 500 splits | 600→1,100 | 501 | **9.58 MB** | **501/501** | 139 ms | 90 ms | 111 ms |
| 500 removes | 600→100 | 501 | 3.54 MB | **501/501** | 16 ms | 14 ms | 24 ms |
| 450 splits, 1,500-clip episode | 1,500→1,950 | 451 | **16.0 MB** | **451/451** | 65 ms | 75 ms | 90 ms |

  The parsed 9.58 MB archive occupies **29.1 MB of JSC heap** by itself, before the decoded
  document, the cached file text or a save's second packed copy are counted.

## Status of the initial N6 findings (resolution check)

| Initial finding | Status | Notes |
|---|---|---|
| Opus B1 / Astra A1 / Fable B1: uncoalesced decode, cache invalidated on write | **Resolved** | `ExactTextCache.load` single-flights, `install` writes through after the atomic write, and failed loads delete only their own entry (`document-cache.ts`). Hits still reread and compare the real text. |
| Opus B2: storage ∝ states × clips, ripple defeats interning | **Partly resolved** | Same-cardinality timing edits are now grouped shift deltas, with a checkpoint ≤49 deep. **Any change in clip count writes a full layout** (R1). |
| Opus defect 1 / Astra A4 / Fable D1: hour envelope shows solid blocks or nothing | **Resolved visually** | 0.16-unit stroke, focus band in the same SVG. Lane prioritization is still poor (R3). |
| Opus defect 2: Play waits for the envelope | **Resolved** | `buildAudition` returns `lanes:[]`. `auditionWave` is a separate resource keyed by owner/spec, and copies only when `activeWave.owner == auditionSource`. |
| Opus defect 3: missing waveform looks like silence | **Resolved** | `WaveLane.missing` plus the "Waveform unavailable on this device" text. |
| Opus defect 4: unbounded lanes | **Resolved** | 8 wide / 4 phone, Show all. A/B controls sit above the strip. |
| Opus defect 5: O(clips × points), regex reparse | **Resolved** | `pointCache` per interned `Asset`, `lowerBound` clipping. |
| Opus defect 6: labels from the wrong state | **Resolved** | Labels come from `snapshot.segments`. |
| Opus defect 7: history payload on every refresh, quadratic children | **Resolved** | `workspace(includeHistory)` is true only on history/revision routes. Children use Map push. |
| Opus defect 8: `momentWave` ignores revision | **Resolved** | Asserted. |
| Opus defect 9 / Astra A5: codec validation | **Resolved** | Refs, membership, timing, depth ≤50, bounds and the friendly error. The mutation test covers seven cases. |
| Opus defect 10 / 11: sidebar padding, A/B as tabs | **Resolved** | `aria-pressed` buttons. Context/whole is still `role="tab"`, which is acceptable because it switches content. |
| Opus defect 13: cookie = pairing token; HTTP `limit` | **Resolved / accepted** | Random 32-byte sessions with an 8 h server expiry and a 1,000 cap. The `limit` rebuttal was accepted after I read `service/takes.ts`. |
| Opus defect 14: legacy routes | **Resolved** | |
| Astra A2: Before omits removed audio | **Resolved** | `historyPlan` uses the union extent. Both the plan test and the actual `buildAudition` answer test pass. |
| Astra A6: unbounded media | **Resolved** | Streamed byte cap, Content-Length precheck, ffprobe preflight, SIGKILL deadlines, output caps. Recoverable state is kept without a resubmit (a test asserts `calls==1`). |
| Fable D2–D4: wide nav root / toolbar | **Resolved per gate** | Contract and Mac suites pass. I did not verify visually on the final source (E2). |
| Opus B3 / Fable B2: verification incomplete | **Still open** | See "Evidence status". |

## Findings requiring resolution (current N6 scope)

### R1 — P1: v4 deltas cover only same-cardinality edits; split/remove/duplicate/import store a full layout every time

**Evidence**

- In `studio/document-codec.ts:30`, a delta requires `compatible = parent.entries.length
  === entries.length && every clip id matches by index`. Otherwise it writes
  `layouts[ref]={full:entries}`.
- `splitClip`, `removeClip`, `duplicateClip`, `appendAsset` and `replaceTake` on a split
  error path all change the clip count. Every one of them writes a full checkpoint.
- The probe table above shows the result: 500 splits produce 9.6 MB with 501/501 full
  layouts, and a 1,500-clip episode produces 16 MB.
- `JSON.parse` cannot be split into cooperative turns: 75–90 ms in Bun. The gate records
  that native Exact is slower than Bun (the initial 108 ms overrun came from a 1.8 MB
  file).
- Heap estimate:
  - The parsed archive is 29 MB.
  - The cache retains the file text (9.6 MB) and the decoder closure keeps the parsed
    `PackedDocument` alive for lazy layouts.
  - Each save then builds a second packed object plus its `JSON.stringify` body, plus the
    canonical-key strings from R2.
  - Together this realistically exceeds the 64 MiB host heap that the gate itself reports
    being exceeded earlier.

**Why it matters.** "Cut out the ums" is the core editing loop. Splits and removes are the
most frequent structural edits, more so than ripple take adoption. The gate's "bounded
heap" claim and the 650-clip/501-state native success rest on a fixture with only 50
count-changing edits (`workbench-fixture.ts`, `i%10===9` imports), and all of them append at
the end.

**Feasible fix (pre-GA, so the format can change freely).** Generalize the delta to a
splice against the parent:

- Compute the common prefix and suffix by clip id between `parent.entries` and `entries`.
- Encode `{base, splice:[at, removeCount, insertEntries[]], set, shift}`, applying
  `set`/`shift` to the aligned prefix/suffix as today.
- Mapping by edit type:
  - split = remove 1 + insert 2;
  - remove = remove 1;
  - import/duplicate = insert at the end.
- Fall back to `full` only when the middle replaced span is larger than about 25% of the
  clips.
- Keep the ≤49 depth checkpoints.
- The decoder applies the splice before `set`/`shift`. Index validation stays as it is,
  with the bounds checked against the post-splice length.

**Acceptance.**

- Add a split/remove-heavy fixture mode to `workbench-fixture.ts`, using clips ≥0.3 s.
- Assert that the full-layout count is ≤ ⌈states/50⌉+1 and that the archive is under
  roughly 3 MB at 600 clips.
- Do a cold open plus one edit/undo natively on **both** hosts with zero Overrun/OOM.
- Also run at least one 1,500–2,000-clip native cold open. `MAX_CLIPS` is 2,000, and today
  that scale has only Bun structure checks.

### R2 — P2: the save path retains the full JSON of every layout while packing

**Evidence.** `encoder()` keeps
`canonical: Map<JSON.stringify(entries), ref>` (`document-codec.ts:25-29,42`) for every
state until packing finishes.

- On the gate's own mixed fixture, those keys total **7.17 M characters** per save.
- At 2,000 clips this is roughly 22 M characters.
- That allocation is in addition to the cached text, the parsed archive and the decoded
  document, and it happens on every edit save.
- The 650-clip native edit evidence passes. The margin at `MAX_CLIPS` is unmeasured.

**Fix.**

- Key the canonical layout by a compact digest: for example, two 32-bit FNV-1a lanes over
  the ref/start/end triplets, with the full triplet comparison done only on a digest
  collision.
- Alternatively, restrict dedup to the parent and the undo/redo targets, which are the
  only places where identical layouts recur in practice.

Related but optional: `ExactTextCache` could keep a strong digest of the text instead of the
text itself. The read already pays for decoding the text, so this saves a retained copy the
size of the file.

### R3 — P2 usability: whole-revision lanes hide the edited passage, and the focus band disappears at hour scale

**Evidence.** `navigation-n6-reviewed-history-mac.png` (revision 500, "Change clip volume"
on Speaker 2 at 0:18–0:23):

- `collector()` orders lanes by first clip start. The seven `Import N` lanes all start at 0,
  so they take 7 of the 8 visible lanes, each a sliver at x=0.
- Speakers 2–8, which hold almost all of the audio and include the edited clip, sit behind
  "Show all 58 recordings".
- The focus band is 5.5 s / 3,606 s ≈ 0.15 % of the width, which is not visible.

**Fix.**

- Order lanes as follows:
  1. lanes intersecting `[focusStart, focusEnd]`;
  2. then descending audible coverage in the window;
  3. then first start.
- Fold lanes with coverage under about 1 % into the "+N recordings" summary.
- Render the focus with a minimum visual width (for example ≥0.6 viewBox units) plus a
  caret, so a short change stays locatable in a whole-revision window.
- For windows over about 2 minutes, show the single occupancy minimap row suggested
  initially, with per-speaker lanes on demand.

## Lower-priority defects and hardening

1. **P3 — "lazy" is lazy retention, not lazy work.**
   - `decoder.state()` validates each unique `(layout, assets, duration)` by reading
     `project.segments` (`document-codec.ts:78`), so every cold decode still materializes
     every layout once, at O(states × clips).
   - `expanded` evicts in insertion order (FIFO), not LRU, because hits do not refresh.
   - The behaviour is correct and the yields bound turns, but the gate wording should say
     "validated once, four layouts retained".
   - Making the cache a true LRU is a one-line `delete`+`set` on a hit.
2. **P3 — the ownerless normalization path re-triggers eager materialization.**
   - `readDocument` (`app.ts:25`) and `validateDocument` (`app.ts:51`) rebuild states with
     `{...s.project, showId}`. The object spread invokes the `segments` getter for every
     state, which is the OOM pattern N6 removed.
   - In `readDocument` this also forgets the cache, so the cost repeats on every read.
   - Reachable only for documents with an empty `showId`. Pre-GA, so this is not a
     compatibility gate.
   - Fix: patch `showId` at the codec level (header-only), or reject ownerless documents.
3. **P3 — whole-revision A/B windows are not aligned.**
   - With `context=false`, `historyPlan` uses `end=snapshot.project.duration` for each side
     separately, so B can be shorter than A.
   - Switching clamps the playhead (`min(r.duration, switchPosition)`), so a listener near
     the end of A jumps.
   - Use the union `extent` for both sides here too, padding the shorter side with silence,
     to match the around-edit mode.
4. **P3 — the idle history strip is unlabeled.**
   - When nothing is auditioning, `momentWave` renders the After (`"history"`) envelope.
     The strip caption says only "source peak envelopes".
   - Fix: add "B · After" (or "A · Before" when active) to the caption.
5. **P3 — the service keeps raw downloads.**
   - `worker.ts:75-78` keeps `${job.id}.download` (up to 512 MiB) after a successful
     `processMedia`, next to the converted WAV.
   - Fix: delete it after the rename succeeds, or document it as intentional provenance
     retention with a disk budget.
6. **P3 — sessions survive pairing-token rotation.**
   - `sessions` is never cleared when the token changes, so it is cleared only by a
     process restart.
   - There is no logout endpoint, and the `Secure` flag depends on the `origin` string.
   - Fix: clear `sessions` on token change and add `POST /session/end`.
7. **P3 — path hardening (carry-over).**
   - `download` builds `app:/data/${data.id}.wav` from an unvalidated service `id`
     (`app.ts:355`). `openProduction` validates UUIDs; `download` should too.
   - App-side `response.arrayBuffer()` downloads have no size cap, unlike the service.
8. **P3 — `importRecording` errors** return `String(e)`, so the user sees `Error: …`. Use
   `.message` as the other sources do.

## Evidence status and objections

- **E1 — strict iPhone: PENDING.**
  - `.tools/n6-release-verify-ios.log` contained only the ~1,069 s preamble and the
    keyboard-minimization note when I wrote this (13:39 local; launched 13:33).
  - I did not count it green. See the addendum at the end for its state when I finished.
- **E2 — full Mac: complete in the log.**
  - `.tools/n6-release-all-mac.log` shows **51 pass / 0 fail / 1 iOS-only skip** across
    app (23), actions (3), audition (6), continuity (4+1 skip), passage (9) and reviewflow
    (6).
  - Objection: the log does not record which source it built.
    - `n6-release-mac-build.log` (13:25:09) begins with "waiting for the Apple build of
      studio already running".
    - `studio/app.ts` and `studio/app.contract` were last modified at 13:24:02.
    - Have each native log print the manifest SHA-256 at start, so frozen provenance is
      checkable rather than inferred.
- **E3 — captures predate the final view source.**
  - These images were taken before `app.contract` was last modified (13:24:02):
    - `navigation-n6-takes-iphone.png` and `navigation-n6-note-iphone.png` (12:18);
    - `navigation-n6-takes-mac.png` and `navigation-n6-arrange-mac.png` (12:18);
    - `navigation-n6-hour-*` (12:20–12:21);
    - `navigation-n6-reviewed-history-mac.png` (13:19).
  - In the iPhone takes capture, "Return to episode · paused" renders in the platform
    accent `#287561`. On `studio.panel` that is **2.85:1**, and on `studio.canvas` it is
    **3.21:1**, below 4.5:1.
  - The source now sets `color="studio.ink"` (`app.contract:2864`; ink on panel ≈ 15:1).
    No current capture or completed strict audit confirms that it renders that way.
  - Only the keyboard captures (13:27–13:34) are from the final source.
  - Recapture takes/note/history on both hosts after the strict run.
- **E4 — keyboard evidence is good.**
  - The full numeric keyboard is now really visible (`n6-numeric-full-keyboard-ios.log`:
    visible true, overlap 350, top 524; the range was applied as 1.25–2.5).
  - Direction and comment show the 328 pt keyboard with Play/Done.
  - Design nit: on the numeric sheet, the app's accessory "Done" and the system's green ✓
    are two dismiss affordances.
- **T1 — scale fixtures are still friendly.**
  - The mixed fixture always ripples clip `'1'`, which is one uniform shift group, and its
    imports always append.
  - Add splits, removes and middle-of-episode ripples (R1). Also add a branch-heavy case:
    restore to old states, then edit, so the delta base is evicted and rebuilt through a
    long chain.
- **T2 — no test asserts a cache hit.** `ExactTextCache` race tests prove correctness.
  Nothing shows that a second `readDocument` with unchanged text skips the decode. Spying on
  `decode` in the existing cache test is a two-line addition.
- **T3 — `downloadMedia` success integrity is untested.** Only rejection paths are covered.
  Add a multi-chunk byte-equality test; it passed in my probe.
- **T4 — native heap/CPU margins are unquantified.**
  - The lazy-scale logs show success at 650 clips × 501 states.
  - Add a heap-high-water and longest-turn diagnostic to the scale run, so a regression like
    R1 shows up as a number rather than a crash.

## Design and usability feedback

- **History at scale.** Combined with R3, the 500-state list would benefit from grouping
  runs of identical labels ("12 volume changes") and showing affected speakers. That is
  still the biggest navigability gap for long sessions.
- **iPhone transport.**
  - The transport takes about 200 pt (4 rows) during an audition (takes capture).
  - "Return to episode · paused" duplicates information that the parked-status line already
    shows.
  - Make it one row (transport + Fix/Praise) plus a compact tappable status line.
- **Pressed state for A/B.**
  - In the Mac history capture, neither "A · Before" nor "B · After" looks visibly pressed,
    even though the transport shows an audition.
  - Make sure `aria-pressed` has a visual equivalent: a filled selection background, as on
    the Listen/Arrange segment.
- **Mac toolbar title.** It renders in a low-contrast grey, which suggests an inactive
  window. Confirm it is readable in the active key-window state in the final capture.
- **Disabled-looking enabled controls.** Fix/Praise in the wide transport render as muted
  grey while an audition is parked. If they are disabled by design, say why in their label
  ("Return to episode to mark"). If they are enabled, use ink.

## Confirmed non-defects (checked)

- **Delta float exactness.** The encoder verifies `old+delta===new` before grouping and
  otherwise stores `set`. The decoder applies the same addition, so timing round-trips are
  bit-exact.
- **Release of parent entry arrays.** Releasing them after the last child is correct for
  id-ordered states. The decoder enforces `parent < id`.
- **Getter identity.** No code compares `segments` identity or uses `indexOf` across reads.
  Fresh arrays after eviction are therefore safe, and every model edit replaces `segments`
  with a plain array.
- **Async waveform identity.** Stale envelopes cannot attach to a new audition.
  `afterAuditionPlan` clears the lanes, the copy requires
  `activeWave.owner == auditionSource`, and the ticket/intent/owner checks are unchanged. A
  context toggle calls `leavePreview()`.
- **Semantic no-op edits** (`sameProject`) return the same document, so no history entry
  and no write.
- **Delivery semantics remain sound.**
  - Possibly committed sends are retained.
  - Later rejections do not erase an uncertain attempt.
  - `resolve` fences retired IDs.
- **Native PCM code is unchanged.** The gate makes no acoustic-latency claim, and none is
  implied.

## Future scope (not counted against N6)

- **N7.** Providers, assistant and proposals.
  - Fish stays unconnected (cap 10,000, spent 0).
  - Agent edits to the local document should arrive as proposals whose payload is the R1
    splice-delta format.
  - Take envelope memoization for many candidates belongs here.
- **N8.** Cloud/offline sync.
  - Design journal replay on the same parent-relative delta with checkpoints.
  - Note anchors and receipts must pin retained states.
  - A retention or compaction policy, if any is ever introduced, needs explicit UI. None is
    claimed today, which is correct.
- **N9.** Pronunciation, music and quality evaluation; measured acoustic output latency;
  hardware route changes.

## Closure conditions from this reviewer

1. Fix R1 with a split/remove-heavy fixture and assertions. Do a native cold open plus an
   edit/undo at that scale on both hosts, with no Overrun/OOM.
2. Fix R2, or measure a 2,000-clip native save margin.
3. Fix R3, or record it as an accepted UX gap with a target milestone.
4. Read the strict iPhone report (E1) in full, recapture stale evidence (E3), and add
   source-hash provenance to the native logs (E2).
5. New freeze, then reruns of the data suite, the native suites touched by the codec/view
   and the scale logs.

## Addendum — iPhone run state at report completion

At 13:41 local, `.tools/n6-release-verify-ios.log` was still only its 2-line preamble
(478 B, last written 13:34:43). The `exact.mjs verify` process was still running. The
strict iPhone result is **PENDING, not green**. Closure needs the completed report and its
visual findings to be read in full.
