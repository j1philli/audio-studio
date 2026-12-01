# N6 incremental editing candidate — Opus independent cumulative review

Reviewer: Opus. This is a full cumulative review of the N6 incremental candidate. It is not
limited to the diff.

**Read before reviewing:**
- `docs/EXECUTION-ROADMAP.md`
- `incremental-gate.md`, `final-gate.md` and `resolution.md`
- `studio/AGENTS.md`
- My own `opus-final.md`, used to assess the fixes.

I did **not** read any other `*-incremental.md` report. `astra-incremental.md` exists and
was left unopened.

**What I did not do:**
- No source, test, vendor or deployment edits.
- No native builds or UI drives.
- No provider calls, credentials, SDK feedback or subdelegation.

Probes ran only in `/tmp/opus-n6i` (`lineage.test.ts`, `perf.ts`, `retain.ts`,
`canon.ts`). They imported the frozen modules read-only and used the pinned Bun 1.4.2.

## Verdict

**NO P1. The incremental codec is correct and accepted. It improves native publication
about 10×. N6 is still NOT READY TO CLOSE.**

1. Native settlement at structural scale is still 5–9 s. That is better than the
   baseline, but it is not the "usable large-project editing" the gate requires.
2. One latent codec ownership hazard was reproduced as silent mis-persistence. It is not
   reachable through any shipped answer today. The fix is a cheap one-liner.
3. The full native, strict, capture, delivery and separate-workspace evidence on this
   manifest does not exist yet.

## Provenance

- `.tools/n6-incremental-source.json` SHA-256 is
  `209e265b7bb7cf8c38e830a2b52e4981cbbb54be4d0dd7e5a8d9bc7bed09a239`.
- All **115/115** file hashes matched at the start and again at 15:53, after all probes.
- Compared with `72eb…` (111 files), exactly 8 files differ:
  - **Changed:** `studio/document-codec.ts`, `studio/document-save.ts`, `studio/app.ts`,
    `service/document-codec.test.ts`.
  - **Added:** `studio/document-flight.ts`, `service/document-incremental.test.ts`,
    `service/document-flight.test.ts`, `tools/native_structural_stress.ts`.
- No non-test `service/` source changed, so the deployed reviewed backend image still
  matches. The `72eb…` deployment smoke remains valid for the backend only.

**Reproduced by me:**
- `bun test service`: **130 pass / 0 fail / 1,415 assertions** in 7.25 s.
- `tsc --noEmit` exits 0.

**Read, not rerun:**
- `n6-incremental-frozen-data.log`: 130/1,415, the same result as mine.
- Contract log is `[]`.
- Both native build logs print the `209e265b…` fingerprint first and end with complete
  signed development `.app` builds.

## Source-level verification of the brief's claims

| Claim | Verified? | Notes |
|---|---|---|
| Certificate never derived from JSON | **Yes** | `Certificate` is built only by `encoder().certificate()`, from `reused` (exact `StoredState` object identities taken from an `editingProjects` WeakMap hit) and the seed's in-memory LRU. `decoder()` reads `certificate` only as a parameter. Adding a fake `certificate` field to the JSON together with a corrupt clip is still rejected (`canon.ts`). |
| External hydration validates fully | **Yes, as before** | `decodeDocumentText` → `unpackDocumentForEditingAsync` with no certificate, so every state runs the asset/duration/`segments` check. That check expands and validates every layout chain (deduplicated by key). Bad layout ref, forward parent and bad clip are all rejected. |
| Reuse requires exact identity | **Yes** | Reuse needs `known.context===seed`, plus equal id, label, parent and focus (focus by object identity, which the decoder preserves). New states always encode. |
| Distinct contexts fall back to full encode | **Yes** | `seed` is undefined when any state's project belongs to another context. A foreign segment's lineage does not match, so it falls back to content pooling. Covered by the test and by reading the code. |
| Abandoned prepare cannot mutate pools/canonical | **Yes for pools, counters and canonical** (shallow copies; buckets are `slice()`d). **No for segment lineage**: see P2-1. |
| Fresh decoder per save; no old closure or LRU-seed retention | **Yes** | See the retention probe below. |
| Old reads cannot publish after an atomic write | **Yes** | `ExactReadFlight` identity checks, `invalidate` after write, retry on `!current()`. Writers are serialized by `project.lock`, so a writer joins only flights started after the previous writer's invalidation. See P3-2 for the exception path. |
| Exact float replay of deltas | **Yes** | The encoder accepts a `shift` only when `before+Δ===after` bit-exactly. The decoder replays the same operands, so incremental reuse adds no rounding drift. Fable's margin concern is about tolerance at validation, which this change leaves untouched. It remains a non-reproduced theoretical item, correctly queued for N7. |
| Branches, checkpoints and digest collisions | **Yes** | `restore`, branch and undo/redo round-trip in tests. Checkpoint depth comes from `depthOf` over the shared layouts. Canonical lookup still does a full `equal()` on bucket hits. |
| Immutability does not break app code | **Yes in data paths** | I grepped every studio module. There is no in-place `sort`, `push` or assignment on project, segment, asset, muted, undo or redo. `undo`/`redo` are shared with the packed object, but `model.ts` only spreads or slices them. Native coverage of frozen objects is only the structural drive so far (no unhandled errors). The full native suites must confirm it. |

## Measured (Bun, real `answer()` path, in-memory storage; not native evidence)

**Per-edit cost (`perf.ts`):**

| History | Edit (`remove`/`setGain`, end-to-end) | `workspace` refresh |
|---|---:|---:|
| split, 1,950 clips × 451 states | **7–15 ms** (was 266 ms at `72eb`) | 53–87 ms |
| mixed, 1,545 clips × 451 states | 24–33 ms | 112–172 ms |

The codec is no longer the bottleneck. Post-save resource rebuilds now dominate the data
work: `workspace` alone costs 4–8× an edit.

**Retention (`retain.ts`):**
- 300 consecutive saves on 1,950 clips × 451+ states.
- Heap after GC: 6.3 → 8.5 → 8.7 → 8.5 → 8.8 → 8.6 MB.
- A FinalizationRegistry collected **301/301** old generations.
- There is no cross-generation retention of decoder closures, pools or LRU seeds.

## Native structural results (read at cutoff, 15:52; both completed 15:50)

| Host | Publication (control → atomic file) | Settlement median | Settlement min–max | Baseline `72eb` settlement median | Errors |
|---|---|---:|---:|---:|---|
| Mac | **383–763 ms** (was 5.9–8.1 s) | **7.17 s** | 5.22–8.84 s | 13.0 s | `[]` |
| iPhone | **403–605 ms** (was 5.9–6.4 s) | **5.32 s** | 5.08–6.50 s | 11.4 s | `[]` |

Both runs:
- carry the `209e265b…` manifest;
- reach 471 states / 1,930 clips, with revisions 451→470 in order;
- archive 1,248,473 B;
- show no overrun, heap or refusal diagnostics;
- show 471 states after undo/redo.

The driver's `medianSettledMs` uses `values[10]`, the upper median. The true median
differs by 25 ms or less. This is cosmetic.

**Interpretation:**
- Publication is a genuine ~10× native improvement, not a relabel.
- Settlement improved only 45–53%. About 4.5–8 s remains after the file is already
  published. That time is spent in resource refresh, IPC, view work and automation.
- On Mac, settlement rises steadily across the 20 edits: 5.2 s to about 8–8.8 s. The
  baseline rose the same way: 11.1 s to 14.6 s. iPhone is flat.
- I could not interpret the drive's `"tapped"` counter. It grows by about 1.4k per edit
  on Mac and about 230 per edit on iPhone. I make no claim from it.

## Findings

### P2-1 (codec ownership, latent): sibling prepares share one lineage, so a stale sibling segment is silently persisted with different content

`segmentRecords` maps a segment to `{lineage, ref}`. `lineage` is inherited unchanged
across generations (`certificate.lineage = seed.lineage`). Two prepares from the same seed
therefore mint the **same new ref** for **different** content, under the same lineage.

`clipRef` trusts `known.lineage===seed.lineage && Object.hasOwn(clips,known.ref)` without
checking the content.

**Reproduction (`/tmp/opus-n6i/lineage.test.ts`):**
1. Prepare A from `base` with gain 0.2 on clip 2. Treat it as abandoned (write failed).
2. Prepare B from `base` with gain 0.7 on clip 2. B is installed.
3. Commit B with A's frozen clip-2 segment.

Result:
- In memory, the commit has gain **0.2**.
- The persisted body and the returned document both have gain **0.7**.
- The save reports success.

With clip 3 instead of clip 2, the aliased record has a different id, and the save fails
closed with "history archive is incomplete".

**Reachability:**
- Not reachable through shipped answers. Every `writeDocument` runs under
  `project.lock`, and a failed write's `compact` document is discarded.
- It becomes reachable as soon as any code builds a state from a non-current document's
  segments, for example a failed-write retry that keeps its prepared document. N7
  proposals and N8 merge are exactly that shape.

**Fix (O(1) per segment):**
- In `clipRef`, also require that `clips[known.ref]` equals the segment's non-timing
  fields (8 scalar compares).
- Or store the `Content` object reference in the record and check
  `clips[known.ref]===content`. That costs one pointer, not a document or context.

Add the regression above. **Recommend fixing in N6**, since the source is reopened anyway.
At minimum, it must land before N7 proposals.

### P2-2 (performance gate): native settlement is still 5–9 s at 1,950 clips / 451 states

The codec correction is real. But a user-visible refresh of 5–7 s per structural edit on
Mac, rising to about 9 s, and about 5.3 s on iPhone does not meet the gate's own bar that
this is "required, not accepted as a deferred usability limitation".

The remaining time is after publication. That points at refresh fan-out: `workspace`
alone costs 55–120 ms per refresh in Bun at this scale, plus arrangement/wave/history
resources, IPC and view diffing of a large score.

**Feasible next steps:**
1. **Separate the fixed automation floor.** Run the same driver on a 10–60-clip project
   and report its settle time. Then report `structural − floor`, so automation scroll and
   `clock` cost are not attributed to the app.
2. **Instrument per-resource answer wall time inside the native run.** The engine's
   `measuring:true` scope stats exist. Name the top refreshers.
3. **Explain the Mac upward trend** (both baseline and candidate). Check for accumulating
   view nodes, route scopes (`route built 44 / ended 41`), observers, or the wave/LRU
   caches keyed by superseded identities.
4. Likely wins:
   - incremental `buildWorkspace` keyed by immutable segment identity, since segments
     are frozen and stable across reused layouts;
   - a narrower post-edit refresh (only workspace rows plus history tail);
   - virtualization of the 1,950-row score if it is fully materialized.

**Gate options:**
- Accept an explicit, disclosed bound with user-facing progress.
- Or keep the gate open until settlement is under about 1–2 s.

Either way, the wording must state 5–9 s, not "fixed".

### P3-1: canonical buckets are empty after every cold open

`canonicalRecords` is populated only by the encoder. A cold, file-decoded context has
`canonical: new Map()`, and every seeded save copies the seed's buckets. So layouts that
existed before the session opened never deduplicate. In `canon.ts`, returning to state 0's
exact layout produced a new delta in both cold and warm runs.

The impact is correctness-neutral and the file grows by one small delta record. It is a
regression from `72eb`, where every save rebuilt full buckets.

Fix options:
- persist an untrusted digest per layout as a hint (it is still verified by `equal()`);
- or rebuild buckets lazily on the first full-layout encounter;
- or accept and document it.

### P3-2: `writeDocument` skips `invalidate` when `atomicWriteFile` throws

If a host write lands its rename but then reports an error, an older flight stays
joinable. The next locked writer could then commit on a stale document. This needs an
unusual host failure.

Fix: `try { await atomicWriteFile } finally { documentFlights.invalidate(storage) }`.

### P3-3: reuse compares a fixed metadata field list

`state()` reuses a stored state when `id`, `label`, `parent` and `focus` match. If
`Snapshot` gains a field later (an author or proposal id, say), edits to that field would
be silently dropped on reuse.

Fix: derive the comparison from the stored keys, or assert the key set in a test.

### P3-4: carry-overs from `opus-final.md`, unchanged

- Ownerless normalization spread (`app.ts` `readDocument` and `validateDocument`). It now
  also forces a full encode.
- Sessions survive pairing-token rotation.
- `String(e)` user error prefixes.
- Absolute 180 s download deadline.
- Whole-revision lane ordering.
- Native per-keystroke drain (20 s bound on iPhone). It is not re-measured on this
  freeze.

### Fable's queued items (independent evaluation)

- **Timing margin.** Unaffected and still theoretical. Incremental replay is bit-exact.
  N7 is fine.
- **Corrupt retained artifact recovery.** The service is unchanged. It must land before
  live provider acceptance, as queued.

## Cumulative areas re-checked for regressions

- The UI/Contract, Swift, service, Fish/MCP, auth, deploy and take/production modules
  are byte-identical to `72eb…`. My `opus-final.md` assessments still apply to them.
- `app.ts` changes are limited to:
  - imports;
  - the flight-wrapped `readDocument`;
  - invalidate/install in `writeDocument`;
  - `serializeDocumentAsync` in `archiveSession`, which is incremental and writes a
    self-contained packed archive; shared pools are copied by key.
- Session archives decode through the same fully validating cold path.

## Evidence counts on `209e265b…`

| Item | Count / state |
|---|---|
| Data | **130 / 1,415**, reproduced. 8 new tests (codec/incremental/flight) green. |
| Types / Contract | Clean / `[]` |
| Native builds | Mac and iPhone complete, fingerprinted |
| Structural native | **2/2 hosts complete**: 20 removes each, 471 states / 1,930 clips, `errors:[]`. Publication about 0.4–0.76 s. Settlement medians **7.17 s Mac / 5.32 s iPhone**. |
| Full Mac / iPhone functional suites | **none yet** |
| Strict iPhone | **none yet** |
| Send / recovery fixtures (4) | **none yet** |
| Captures | **none yet** |
| Typing / direction stress | **none yet** |
| Separate-workspace build, AppDrop | **none yet** |
| Backend | Unchanged; the `72eb…` deployment smoke applies |
| Acoustic / live provider | none, no claim |

Fixtures are synthetic: repeated bundled source, no provider calls.

## Remaining gate

1. Fix P2-1 (one-line content check plus regression), or record it as a must-fix before
   N7 with the reproduction.
2. P2-2: produce the automation-floor control and a per-resource breakdown. Then either
   reduce settlement materially or record an explicit disclosed bound. Do not describe
   structural editing as "fixed" at 5–9 s.
3. On this manifest:
   - full Mac (51 + 1 skip expected) and full iPhone (52) suites;
   - strict iPhone, read in full;
   - all four isolated Send/recovery fixtures;
   - current captures;
   - typing/direction drain stress;
   - separate-workspace build.

   These also prove frozen objects are safe across every native answer.
4. AppDrop trial on the new frontend.
5. Read the other two incremental reviews and record the resolutions.

The P3 items may be deferred with recorded targets. N7 providers, assistant and proposals,
N8 cloud sync and conflicts, and N9 pronunciation and music remain authorized future scope.
They are not N6 defects.
