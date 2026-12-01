# N6 final cumulative review — Opus

Reviewer: Opus. This is an independent full cumulative review of the N6 final correction
candidate.

**Read before reviewing:**
- `docs/EXECUTION-ROADMAP.md`
- `final-gate.md`: read at start, and again at 15:03 after it was updated.
- `recheck-resolution-in-progress.md`
- `studio/AGENTS.md`
- My own `opus-recheck.md`, used to assess resolutions.

I did **not** read any other `*-final.md` report. The updated `final-gate.md` summarizes
Astra's result; I treated that summary as gate text, not as review input.

**What I did not do:**
- No source, test, vendor or deployment edits.
- No native builds or UI drives.
- No provider calls, secrets, SDK feedback or subdelegation.

Probes ran only in `/tmp/opus-n6f` and imported the frozen modules read-only.

## Verdict

**NO NEW P1 DEFECT. The implementation fixes are accepted, but N6 is NOT READY TO CLOSE
on evidence.**

My prior blocking finding R1 (structural edits stored as full layouts) is resolved. R2 is
resolved, and R3 is resolved within its design. One P2 performance and evidence gap
remains: every edit repacks and revalidates the whole history, and that cost is not
measured natively at structural scale on the frozen source.

Required gate evidence that is still missing:
- strict iPhone verify (still running, preamble only);
- iPhone Send and recovery;
- iPhone captures;
- deployment smoke and the AppDrop trial.

## Provenance and reproduction

**Manifest**
- `.tools/n6-final-source.json` SHA-256 is
  `72eb547ccd231d023e8c79ba559acb1938ba51f82709ae188acd27243677e079`.
- All **111/111** file hashes matched at the start of the review and again at 15:05 local,
  after all my probes.

**Data and types**
- `bun test service` (pinned Bun 1.4.2): **122 pass / 0 fail / 1,324 assertions**.
  The run took 49.8 s under concurrent build load, against 8.8 s in the gate log.
- `tsc --noEmit` exits 0.

**Native logs from the final freeze.** I read each one in full. Every one prints the
`72eb547c…` fingerprint first.

| Log | Result |
|---|---|
| `n6-final-frozen-all-mac.log` | **51 pass / 0 fail / 1 iOS-only skip** (app 23, actions 3, audition 6, continuity 4+1 skip, passage 9, reviewflow 6) |
| `n6-final-frozen-all-ios.log` | **52 pass / 0 fail** (23/3/6/5/9/6). This is the functional suite only, not the strict verify. |
| `n6-final-send-mac.log` | 1/1 pass |
| `n6-final-recovery-mac.log` (15:03) | 1/1 pass. Same test name, "native Send preflight delivers the frozen package…", presumably run with the recovery fixture variant. |
| `n6-sustained-ripple-{macos,ios}.log` | 84 actual edits, 585 states, 600 clips, `errors:[]`. On iPhone, the 21-keystroke direction burst hit `NOT settled (requests) … bound (20 s)` before settling, with the correct text persisted. |
| `n6-final-{captures,hour-captures,note-arrange}-mac.log` | Six current Mac captures, all after the freeze (14:54–14:58). |
| `n6-final-repro-mac.log` | The separate-workspace Mac build completed (`Build complete`, signed app path). I checked `/private/tmp/audio-studio-n6-final-repro`: all **47/47** manifest `studio/` files match. The log does not print the fingerprint line, and no tests were run from that workspace. |

**Still pending, not counted green:**
- `n6-final-frozen-verify-ios.log` is still 580 B: the fingerprint, the "about 1030 s"
  line and the simulator keyboard note. It was last written at 14:53:38, and its
  `exact.mjs verify ios --strict` process (PID 65907) was still alive when I last checked
  at 15:05.
- No iPhone Send or recovery logs exist for this freeze.
- No iPhone captures exist for this freeze.
- There is no deployment smoke and no AppDrop trial.

**Interim, not final-source evidence:**
- `n6-sustained-split-{macos,ios}` carry the fingerprint `653dd489…` (108 files). That
  is an earlier source.
- Their result files show **`actualEdits: 1`**: one Quieter, then undo and redo, on 1,950
  clips and 452 states.
- The large 72 MB interrupted/retry logs are also from the earlier corrected source, as
  disclosed.

## Resolution of my recheck findings

| Recheck finding | Status | Evidence |
|---|---|---|
| **R1 P1**: full layout on every split/remove/import | **Resolved** | Prefix/suffix splice deltas, depth ≤49 checkpoints, decoder bounds checks. Reproduced: 1,500→1,955 clips / 461 states = **1.25 MB, 10 full layouts** (was 16 MB, 451/451). 600-clip 500 splits = 0.89 MB, 11 full. 500 removes = 0.42 MB. Mixed = 1.68 MB. The splice average is one entry. |
| **R2 P2**: canonical map keyed by full layout JSON | **Resolved** | Keys are two-lane FNV digests, with full `equal()` comparison on collision. A transient `JSON.stringify` is still built per state for hashing (see P3-1). |
| **R3 P2**: hidden edited lane; focus band invisible at hour scale | **Resolved within its design** | Lanes sort by explicit `priority` (changed clip IDs), then focus overlap, then coverage. The current hour captures show the changed Speaker 2 first in both modes. The SVG focus has a minimum width and a visible caret. See P3-3 for the remaining whole-revision ordering nit. |
| P3 lazy validation / FIFO cache | Resolved | Decoder and encoder caches now refresh on hit (true LRU). |
| P3 ownerless normalization spread | **Open (P3)** | `readDocument` (`studio/app.ts:28`) and `validateDocument` (`studio/app.ts:50`) still spread `{...s.project, showId}`. This materializes every layout and drops the lazy getter. It is reachable only for documents with an empty `showId`; pre-GA. |
| P3 whole-revision A/B not aligned | **Resolved** | `historyPlan` uses the union `extent` for both sides; `paddedWindow` pads with silence. |
| P3 idle strip unlabeled | **Resolved** | "B · After" caption is visible in the current captures. |
| P3 service keeps raw downloads | **Resolved** | `worker.ts` removes `${id}.download` after `succeeded`. A failed process keeps it, and `resume` → `downloading` reprocesses it with no GET and no submission. |
| P3 sessions survive pairing-token rotation; no logout | **Open (P3)** | `server.ts:44-49` only expires sessions or evicts at the 1,000 cap. |
| P3 unvalidated download id; uncapped app download | **Resolved** | `recordingId` UUID check, 400 MiB file-body cap, app-owned staging, native PCM/duration/tail validation, then rename. |
| P3 `String(e)` user errors | **Open (P3)** | `app.ts:521,526,531,552,558,578` still show "Error: …" prefixes. |
| E1 strict iPhone | **Still pending** | See "Provenance and reproduction". |
| E2 log provenance | **Resolved** | Every native log in the final freeze begins with the manifest fingerprint. |
| E3 stale captures | **Mac resolved; iPhone pending** | |
| T1 friendly fixtures | **Mostly resolved** | `workbenchHistory` has split and remove modes, plus forced-collision and evicted-parent branch tests. The native final-source stress still seeds `'gain'` only (P2-1). |
| T3 `downloadMedia` success test | Resolved | Covered in `recording-download` and media tests. |

## Findings

### P2-1: every edit re-encodes and revalidates the entire history, and native wall-clock at structural scale is unmeasured on the frozen source

**Evidence.**

What each save does today:
- `writeDocument` calls `prepareDocumentSave`.
- That runs `packDocumentAsync` over **all** states, then `JSON.stringify`, then
  `unpackDocumentAsync` over **all** states.
- After a save the document is getter-backed again by design. The next edit therefore
  rematerializes every layout and hashes every state again.
- The cost per edit is O(states × clips), even for a one-clip gain change.

Measured in Bun/JSC on Apple silicon, through the real app sources with an in-memory
storage, as in the `service/review-isolation.test.ts` harness:

| History | `setGain` (one edit, end-to-end, no yields) | `prepareDocumentSave` with yields (10 edits) |
|---|---:|---:|
| gain-only, 600 clips × 585 states (the native typing fixture) | 47 ms | 60–80 ms |
| mixed, 655 clips × 511 states | — | 0.7–1.6 s |
| split, 1,955 clips × 461 states | **266 ms** | **1.1–2.1 s** (pack 0.63–0.81 s, unpack 0.10–0.24 s) |

- Synchronous `packDocument` of the split-history document alone took 280–325 ms.
- Astra's full data run hit a five-second codec test timeout under load, as recorded in
  the gate. That is consistent with this CPU profile.

**Why it matters.**
- The native engine runs this same JavaScript off a JIT-class baseline. An earlier gate
  note records a 108 ms overrun from a 1.8 MB file.
- The save path holds the `project.lock` flock. Other writers wait on it with a 10 s
  timeout, including the `guardedReview` path behind direction and comment typing.
- The UI gates on `pending(saved)`.
- No native run measures real-clock save latency at structural scale on this freeze:
  - The final-source native stress uses `workbenchHistory(…,'gain',600)`. This is a
    gain-only seeded history with no splice layouts.
  - Its 84 edits are take/gain/nudge on 600 clips.
  - The 1,950-clip split run is on `653dd489…` with **one** actual edit.
  - Driver `clock settle` hides wall time. Only `clock +N` lines print `real=`.

This is not a proven user-visible failure; it is an unquantified risk on the core
edit loop at `MAX_CLIPS`.

**Feasible fix: incremental save.**
- When the decoder builds a `Snapshot`, keep a WeakMap from that object to its source
  `StoredState` and layout ref.
- In the encoder, reuse the stored layout, asset and bin records verbatim for any state
  whose `project` is still the decoded getter-backed object.
- Encode only new states, whose parent is usually the cached cursor layout.
- Validate on read only the new states, plus any layouts whose base changed.

This makes a save O(new states × clips) plus one `stringify`. Pre-GA, the format can
change freely.

**Minimum to close the evidence gap:**
1. On the frozen source, run `tools/native_stress.ts <host> split` with ≥20 actual
   structural edits (split/remove/gain, not one Quieter) on both hosts.
2. Use `clock +N` steps or a per-edit `real=` probe, so the log records wall-clock save
   latency.

### P3-1: hashing still builds a transient full JSON per state

`digest()` calls `JSON.stringify(entries)` before running FNV. At 1,955 clips that is
about 60 KB per state and about 27 M characters per save, which is transient but
repeated. The fix is to hash the triplets directly: the ref characters plus the
`Float64` bits of start and end. This becomes moot if P2-1 is fixed incrementally.

### P3-2: native per-keystroke drain is slow even at 600 clips

**Evidence.**
- In `n6-sustained-ripple-ios.log:276-298`, 21 `direction` keystrokes followed by Escape
  gave `NOT settled (requests) … bound (20 s)`. That is roughly ≥1 s per queued
  `directionSaved`.
- In Bun, the same `setDirection` plus a `workspace` refresh costs about 0–3 ms per
  keystroke, even at 1,955 clips.
- So the cost is in native refresh, view work or IPC, not in the data sources.

**Impact.**
- Persisted text is correct, and typing stays local (`retakeDirection = v`).
- But a 20 s backlog widens the window for losing the last keystrokes on termination.
- During that backlog, direction saves contend with edit saves on the project flock.

**Recommendation.**
- Coalesce `directionSaved` (latest value per clip) while a save is in flight.
- Flush on blur, Escape and background.
- Make `directionSaved` refresh only `takePanel` and the clip's direction field, not the
  whole workspace.
- Record per-keystroke `real=` in the stress log.

### P3-3: whole-revision lanes rank focus overlap above coverage

In `navigation-n6-final-hour-whole-mac.png` (60:05 window), Speaker 2 (changed) and
Speaker 3 are first, which is correct. They are followed by six `Import N` lanes that are
2-pixel slivers at x=0: they outrank full-hour speakers because their clips overlap the
0:18–0:23 focus. "Show all 57 recordings" hides the speakers that cover the hour.

Recommendation: for `context=false`, sort by priority, then coverage, and fold lanes
under about 1 % coverage into a summary. The fixture's 50 imports at t=0 exaggerate
this, so it is a usability nit, not a defect.

### P3-4: native download deadline is an absolute 180 s

`recording-download.ts` sets `exactTimeout:180000` and `AbortSignal.timeout(180000)`
for bodies up to 400 MiB.

- A 60-minute 24 kHz mono 16-bit line recording is about 173 MB. On a slow phone link
  under about 1 MB/s, it can never complete.
- Retry restarts from zero, with no Range resume.
- The current product generates per-line recordings, so this is a P3 now. It becomes a
  constraint for N9's 30–60-minute workflows.

Fix: use an idle/progress timeout, or a deadline scaled to the expected size, and
consider Range resume into the staging file.

### P3-5: carry-overs still open

- Ownerless normalization spread (`app.ts:28,50`).
- Sessions not cleared on pairing-token rotation, and no `POST /session/end`
  (`server.ts:44-49`).
- `String(e)` messages (`app.ts:521–578`).

None of these block N6.

### Design and usability observations (current Mac captures, non-blocking)

- **Note detail** (`navigation-n6-final-note-mac.png`). The envelope strip and its
  caption render **above** the "Fix · Maya" heading, and a 1.25 s window draws as
  sparse ticks. Put the heading first, and render short windows as a filled envelope.
- **Toolbar title contrast.** The toolbar title and the Listen/Arrange labels render
  grey, low-contrast, in every Mac capture. This may be the driver's non-key window state.
  Confirm it in the strict/visual pass, or capture a key window.
- **A/B pressed state.** It is still not visually distinct when idle. The "B · After"
  caption now disambiguates which side the strip shows, which is acceptable.
- **Takes capture.** "Timing" is selected while the panel shows Performances. I traced
  this: `editPassage` sets `passageView="arrange"` and `revealPassageTakes` scrolls to the
  takes. It is consistent, not a defect.

## Confirmed non-defects (checked this pass)

- **Splice codec correctness.**
  - Prefix and suffix matching is by clip id, then `set`/`shift` on the aligned array.
  - Inserted entries never produce a spurious `set`.
  - The decoder bounds-checks the splice against the current length and `MAX_CLIPS`.
  - `touched` forbids overlapping `set` and `shift` indices.
  - Rounding: split now derives the source cut from the rounded timeline cut. The
    500-split roundtrip passes.
- **Bounded retention after editing.**
  - Every `writeDocument` installs the decoded lazy document from the packed object.
  - `prepareDocumentSave` asserts that all segment arrays are getter-backed after each
    save.
  - I verified 10 sequential edits per scenario; heap stayed at 4–18 MB after GC in Bun.
- **Rename-on-verify download.**
  - The partial file is always removed in `finally`.
  - The existing recording and document are untouched on failure.
  - The native tail read rejects truncated WAV headers.
  - Episode timing is checked before any line download.
- **Service media.**
  - `downloadMedia` publishes only complete files, via a unique partial and rename.
  - `processMedia` writes `.partial.wav` and then renames it.
  - A retry with an existing raw file skips the GET.
  - Repeated failure moves the job to `failed` with the raw file retained.
  - `resume` refuses lines that are `needs_review` and never resubmits.
- **History union A/B.** Both sides use `extent = max(revision, parent)`, so switching
  never clamps.
- **Direction/comment durability.**
  - Both are `queue` mutations.
  - Comment saves carry `version`.
  - Drafts are source-qualified.
  - The final text is verified on both hosts.

## Future scope (not counted against N6)

- **N7.** Providers, assistant and proposals. Proposals should reuse the splice-delta
  payload. Fish credits spent remain 0.
- **N8.** Cloud sync and conflicts. The incremental save in P2-1 is the natural base for
  journal replay.
- **N9.** Pronunciation and music. Long-recording downloads need P3-4 resumable
  transport. Acoustic latency and hardware evidence are still outstanding.

## Evidence counts

- Data: **122/1,324** reproduced.
- Types: clean.
- Mac: **51 + 1 skip** (final source).
- iPhone functional: **52** (final source).
- Native Send: Mac **1/1**. The recovery variant on Mac: **1/1**. iPhone: **none**.
- Sustained typing/edits: **84 edits / 585 states** on each host (final source,
  gain-only seed, 20 s iPhone drain).
- Structural native scale: **1 edit**, on an earlier source.
- Strict iPhone: **PENDING, preamble only**.
- Current captures: **6 Mac, 0 iPhone**.
- Separate workspace: **Mac build only**, studio sources hash-matched.
- My probes: 7 scratch scripts, all read-only.

## Remaining gate

1. A complete strict iPhone report, read in full. Visual, contrast and relaunch findings
   must be resolved or accepted.
2. iPhone native Send and lost-response recovery on the frozen source.
3. Current iPhone captures (takes, note, history, layout).
4. P2-1: either the incremental save, or a frozen-source native split-mode stress with
   ≥20 structural edits and recorded wall-clock save latency on both hosts. Gate wording
   should not imply native structural-scale editing was validated until then.
5. Service deployment smoke and the AppDrop trial.
6. Fable's final review and the resolutions.

The P3 items may be deferred with a recorded target.
