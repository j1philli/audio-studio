# N6 cumulative review — Opus

Reviewer: Opus (independent; no other N6 reviewer report read). Scope: whole cumulative
project at the frozen N6 candidate. N5 is the staged baseline; unstaged/new files are N6.

## Verdict

**NOT READY TO CLOSE.** The N6 UI and navigation work is substantive. Wide Mac has a real
three-column workspace, native bar segments and More, phone pushes, timeline-note Back,
and honest "source peak envelope" labelling. The immutable model is still correct.
Three things block closing:

1. The known cold-load overrun is not the only scale problem. The data module decodes
   the whole history file in several places at once and after every edit.
2. The version-3 storage claim ("interns… bounded serialized size") was only measured
   on the best case for interning. Ordinary ripple/move edits defeat it, and storage
   grows towards tens of MB.
3. The frozen strict iPhone run and the full Mac run have not finished. They are not green.

### Reproduced / verified by this reviewer (read-only)

- Fingerprint recomputed: 97 files, no hash mismatch,
  `3b5d7c1ab3e0a00cc72a5641eb1b103eba8ae49a372bd4523e5cd3d0db9fc479`. Source is still frozen.
- `bun test service`: **94 pass / 0 fail / 648 assertions**. `tsc --noEmit` is clean.
- I ran a scratch probe in `/tmp/opus-n6-probe` (no repo writes) with Bun on Apple
  silicon. Native Exact is slower: the same work gave a 108 ms overrun there.
  - 60-min / 600-clip / 501-state packed file (1,801,073 B): `JSON.parse` **17 ms**,
    `unpackDocument` **49 ms**. That is ≈66 ms per cache miss. Pack+stringify on every
    write is **13–15 ms**.
  - 200 distinct timing edits (move a different clip each time) → 855 KB. Interning
    holds up here because only one clip changes per state.
  - **50 ripple take adoptions** on the 600-clip fixture → **6.92 MB, 30,550 clip
    records**. Extrapolating linearly, 500 ripple edits would be ≈70 MB. That whole file
    is rewritten atomically on every edit and fully re-decoded on the next read.

## Blockers (current N6 scope)

### B1. History decode is uncoalesced, invalidated by every write and duplicated across resources

The 108 ms overrun is a symptom of the read path, not just a slow decode.

- `studio/app.ts:17-33` `readDocument` caches only after a full decode. There is no
  in-flight promise, so cold mount decodes the whole history once per resource that
  starts at the same time. That includes `navigation`, `validateEpisode`, `project`,
  `workspace`, `arrangement`, `takePanel`, `momentWave` and `listeningState`
  (`studio/app.contract:401-532`).
- `studio/app.ts:35-38` `writeDocument` *deletes* the cache. The document it just wrote
  is the newest one known. Then `mutation saved … refreshes project, workspace,
  takePanel, navigation` (`app.contract:~514`), and `arrangement` re-keys on revision.
  So each edit pays roughly 5 × (read + 1.8–7 MB decode + compare + parse + unpack).
- Every cache *hit* still reads, UTF-8 decodes and string-compares the whole file
  (`app.ts:20-21`). That cost grows with history size on every call.
- Hidden-but-mounted resources (`navigation`, `episodeStatus`, `takePanel`) need only the
  current project, yet they decode all 501 states.

**Fix, in order of leverage:**

1. **Write-through cache.** In `writeDocument`, build `body` once, write it, then
   `documentReads.set(storage,{text:body,doc})`. The doc is already normalized when the
   edit path uses it. Its consistency still rests on the text comparison.
2. **Single-flight read.** Keep `inflight: WeakMap<Storage,Promise<{text,doc}>>` so
   concurrent cold callers share one decode.
3. **Split head from history (recommended structural fix).** Write
   `project.json` = `{version, cursor, head project, nextId, nextClipId, undo, redo}`
   and `history.json` = interned states. `read()`/`navigation`/`project`/`arrangement`/
   `takePanel`/`validateEpisode` then parse only the head (≈a few hundred KB at 600
   clips). `workspace.history`, `momentWave`, history/note `buildAudition`,
   `historyStep`/`historyRestore` load history lazily. Pre-GA, so no migration is needed.
4. Cooperative chunked `unpackDocument` (`document-codec.ts:31-36`, yielding every N
   states) is fine as a supplement. It **cannot** split `JSON.parse`, which is atomic:
   17 ms in Bun for 1.8 MB, and roughly ×4 at the 6–7 MB sizes above. On its own it
   will not keep a 6 MB archive under the 100 ms turn budget on iPhone.

**Acceptance:** a cold-load native run on the scale fixture with zero `Overrun`/"asked
again" lines, on **iPhone** as well as Mac, and with a ripple-heavy fixture (B2), not
only the gain fixture.

### B2. Version-3 storage scales with states × clips, and ripple edits defeat interning

- `document-codec.ts:17` stores a full ordered `clips:string[]` per state. 2,000 clips ×
  501 states = 1M refs, and that is the ≈6 MB in `document-codec.test.ts:21-27` *with no
  content change at all*.
- `model.ts:140` ripple `replaceTake` (and any multi-clip timing change) creates a new
  record for every later clip. Each shifted clip is new content, so interning saves
  nothing (probe: 50 edits → 30,550 records, 6.9 MB).
- There is no retention, compaction or cap on `doc.states`, `doc.undo` or `doc.redo`
  (`model.ts:54-73`).
- The evidence fixture (`tools/make_workbench_fixture.ts:7`, the 500-state test
  `document-codec.test.ts:16`, and the 2,000-clip test `:23`) alternates **one clip's
  gain between two values**. That is the single best case for content interning. The
  gate's "bounded serialized size" wording isn't supported for realistic sessions.

**Fix (feasible now, and it also fits N8):**

- Store each state as a **delta from its parent**: `{parent, set:{clipId:ref}, removed:[ids],
  order?:ref}`. Write a keyframe of full refs every K states (e.g. 50), so materializing
  a state costs at most K deltas.
- Represent a ripple as a delta of changed clips, or store timing `start/end` in a
  per-state `Float64` array keyed by clip order, separately from immutable
  text/asset/source fields. Then a ripple adds 600 numbers, not 600 records.
- Add a retention policy: for example, keep every state on the current undo spine, every
  branch head and every state referenced by a note anchor or receipt. Coalesce the rest
  into "N edits" checkpoints after M states. Show this honestly in History.
- Add a ripple/move/import-mixed fixture to `make_workbench_fixture.ts`, and assert byte
  size and decode time against it.

### B3. Frozen verification is incomplete

- `.tools/n6-verify-ios.log` (477 B at 12:18) only contains the "about 870 s" preamble.
- `.tools/n6-polished-all-mac.log` is partial: the last section is `continuity.test.contract`.
- The full regressions that passed (`n6-all-{mac,ios}.log`) **pre-date** the final two
  changes, as the gate states. The focused suites (9/9 passage, 6/6 review) don't cover
  actions/menu, continuity, audition, production or launch on the frozen source.
- N6 cannot close until both complete reports, including large-text layout and relaunch,
  are read in full, together with a scale cold-load that is clean on both hosts (B1).

## Other current defects

1. **Hour-scale envelopes show no information.** In
   `docs/ui-audit/evidence/navigation-n6-hour-history-mac.png`, all 8 lanes are solid
   green blocks.
   - Cause: `audition-wave.ts:21` emits up to 240 vertical strokes at
     `stroke-width=0.5` in a `viewBox 0 0 100 80` that is stretched to about 440 pt
     (`app.contract:3014-3016`). That is about 2.2 pt per stroke × 240, which overfills
     the lane. Taking the max per bucket over repeated speech also pins every bucket
     near full height.
   - Fix: emit a closed filled envelope (top contour and mirrored bottom) as a single
     `path`, with `fill` and no stroke. Alternatively, use bucket-width bars with a gap
     (`width = 100/240*0.7`). For windows over roughly 2 minutes, draw clip occupancy
     (speech present or absent per bucket) together with RMS-like height, not max-peak.
2. **Play waits for the envelope.** `app.ts:439` awaits `wavesFor` before returning the
   audition plan, which adds envelope time (25 yields at 600 clips) between pressing Play
   and hearing audio. It also duplicates `momentWave` (`app.ts:442-450`) for the same
   window.
   - Fix: drop `lanes` from `buildAudition`. Give `momentWave` the A/B kind
     (`history-before`) and key the strip on it (`app.contract:532, 2177`).
3. **A missing source looks like silence.** In `audition-wave.ts:15`,
   `assets.get(src)?.bins||[]` yields an empty path, so the strip draws a blank lane. The
   "Silence in this listening window" text (`app.contract:3021`) only appears when there
   are no lanes. Fix: add `missing:bool` to `WaveLane` and render "Waveform unavailable
   on this device", as Takes already does.
4. **Lane count is unbounded.** Simultaneous overlaps always open new lanes
   (`audition-wave.ts:12-13`), each 44 pt tall plus its label. Thirty overlapping imports
   would produce a stack of more than 1,800 pt that pushes A/B/Restore far below the fold.
   On wide Mac, 8 lanes already push "Parent state" off-screen in the hour capture.
   - Fix: cap at 8 visible lanes plus a "+N overlapping recordings" summary lane.
   - Also move the A/B / Restore controls above the strip.
5. **Envelope cost is O(clips × asset points), and the waveform data is re-parsed from
   SVG strings.**
   - `audition-wave.ts:15-16` regex-parses each bin's SVG `path` back into numbers, then
     scans *every* point of the asset for every clip. For one long imported recording
     split into 600 clips, that is 600 full scans.
   - The parse is per call. `takes.ts:43` runs it synchronously per take on every
     `takePanel` refresh.
   - The regex `[\d.]+` silently drops points with negative `y` (peaks above 1.0).
   - Fix: store numeric `peaks:Float32/number[]` on `Asset` (pre-GA, no compatibility
     cost) and cache them per `src` in a module `Map`. Binary-search
     `[sourceStart, sourceEnd]`.
6. **`wavesFor` looks up labels in the wrong place.** `app.ts:145-156` resolves labels by
   scanning states newest→oldest, but `savedAudition` already has the exact snapshot. Use
   `snapshot.project.segments` and `snapshot.project.assets` directly, which is cheaper
   and exact for that revision.
7. **The workspace payload carries the whole history on every refresh.**
   - `app.ts:452-455` returns `historyEntries(doc)` with every refresh, which happens on
     every edit, even when History isn't visible.
   - `model.ts:51` builds the children lists with an array spread per child, which is
     quadratic on wide branch points.
   - Fix: a `history` resource mounted only on history/revision routes, with a `Map`
     push for children.
8. **`momentWave` ignores its `revision` argument.** `app.ts:442-446`: the argument is
   used only as a resource key. Either assert `currentProject(doc).revision===revision`,
   as `buildAudition` does, or remove the parameter.
9. **Codec validation gaps.** In `document-codec.ts:30-35`:
   - Clip `assetId` membership in the same state's `assets` isn't checked, so a damaged
     archive throws `TypeError` from `renderSpec`'s `!` (`model.ts:129`), not the
     "preserved" message.
   - Asset and bin shapes aren't validated.
   - A non-object `assets`/`clips`/`bins` throws `TypeError` from `Object.entries`.
   - Fix: validate refs and wrap the decode in a `try` that maps errors to the friendly
     message.
10. **Library sidebar layout.** At `app.contract:1801-1812`, the section header and the
    episode buttons have no horizontal padding. In both Mac captures, "Signal & Sound" is
    flush to x=0 while the episode title is centered. "Prepare episode…" also touches the
    column edges. Fix: `padding="6px 12px"` and `text-align="left"` on the header and
    rows. Consider using this column for the episode's notes and passages when there is
    only one show.
11. **History A/B semantics.** `app.contract:2187-2191` marks playback actions as
    `role="tab"`/`aria-selected`. VoiceOver will announce tabs that switch content, but
    these start audio. Use toggle buttons with `aria-pressed`; the segmented projection
    can stay. The list's `history-hear-*` (`:2156`) is not disabled on
    `pending(audioPrepared)`, but the detail buttons are. Make them consistent.
12. **Unexplained 2.3 s at cold scale.** `.tools/n6-polished-scale-mac.log:396` shows
    `audioControl` taking **2,286 ms wall** at cold hour load, overlapping a 627-node
    resize. The gate doesn't record it. Explain it before claiming the hour session is
    responsive, or record it as a finding.
13. **Carry-over service hardening** (cumulative, not N6-introduced):
    - `service/server.ts:46` sets the browser session cookie to the raw long-lived
      pairing token. Mint a separate session secret with server-side expiry.
    - `server.ts:150`: the HTTP takes `limit` is an unvalidated `Number(...)`, while the
      MCP path enforces `int 0..5000` (`:237`). Share the zod schema.
14. **Dead legacy surface.** `app.contract:19-24` keeps five `legacy*` routes. The user
    has said compatibility is not a gate, so remove them and their redirect logic to
    shrink the navigation state space and the tests.

## Evidence objections

- **The scale and storage numbers are best-case** (B2). The gate should say "single-clip
  gain alternation" and add a realistic mixed-edit fixture.
- **Cache-hit behaviour is never demonstrated.** `service/audition-owner.test.ts:66-77`
  proves only invalidation, i.e. that the cache doesn't wrongly hit. No test shows that a
  repeated read avoids decode, that concurrent cold reads share one decode, or that the
  native `Storage` object is identity-stable across source calls. The `WeakMap` key at
  `app.ts:16` depends on that. Add a counter spy on `unpackDocument`, or log hits in a
  native diagnostic.
- **The cooperative yield path is untested.** `auditionWavesAsync` yields only when the
  global `scheduler` exists (`audition-wave.ts:30`), and it doesn't exist under Bun. The
  unit test therefore runs the non-yielding path, and the "yields through native CPU
  turns" claim rests on native logs only.
- **The scale fixture repeats one asset.** The point cache inside the collector hides
  per-source parse costs that a real multi-take, multi-import session would pay.
- **Delivery counts need an explanation.** One short scale session logged 111
  `arrangement` and 58 `workspace` fulfilments (`n6-polished-scale-mac.log`). If these
  are refetches rather than yield continuations, that is B1 amplification. State which
  they are.
- **The hour capture undermines the envelope claim** (defect 1). The phone note capture
  (1.25 s window) shows about 22 sparse sticks, because the source resolution is 12 bins
  over the whole asset. Label its resolution, or derive finer peaks at import.
- "Consumed-frame return is not measured acoustic latency" is correctly scoped. The native
  PCM engine is unchanged since N4 and has no new claims.

## Design feedback

- **Transport weight on iPhone.** In `navigation-n6-note-iphone.png` and
  `navigation-n6-takes-iphone.png`, the persistent transport takes about 4 rows (≈200 pt,
  about 23% of an iPhone 16 screen), and "Delete note" sits under it.
  - Collapse it to one row (play / ±5 / Fix / Praise) with a tappable status line that
    expands.
  - Show "Return to episode" only during an audition (it already does), and replace the
    play/pause row instead of adding to it.
- **Shortcuts.** Cmd-Shift-Space/F/P/L are safe but slow for a listen-and-mark loop. Most
  audio tools use plain Space / J-K-L / M. If Exact's key event exposes whether the focus
  is in an editable element, bind the plain keys only outside text entry and keep the
  modified set as a fallback. The current test (`actions.test.contract`) already guards
  comment typing, so this would be safe to add.
- **Envelope as an orientation aid.** For "whole revision" windows, a single
  minimap-style row (clip occupancy coloured by speaker, focus band, playhead) reads
  better than eight identical lanes. Keep per-speaker lanes for windows of 20 s or less.
- **History list.** Rows show only an id and label. Add the affected speakers/clips (for
  example "Speaker 2 · −2 dB"), and group runs of same-label edits ("12 volume changes")
  so a 500-state list is navigable. This pairs with retention (B2).
- **Muted controls look disabled.** On iPhone, "Hear captured mix" / "Locate in episode"
  render in a low-contrast green that reads as disabled. Check contrast and disabled
  styling with the strict audit.
- **Maintainability.** `app.contract` is 3,022 lines, and the `Studio` component is about
  2,000 lines with roughly 100 states. Extracting `HistoryDetail`, `NoteDetail`,
  `WorkspaceLibrary` and `EpisodeHeader` components would lower race risk on each
  change. It is not a blocker.

## Confirmed non-defects (checked)

- Stale audition replies are rejected by `ticket`, `previewIntent`, `previewOwner`,
  source and revision (`app.contract:1175-1180`). A→B switches are safe because
  `beginPreview` bumps the ticket. Taking `auditionKind` from `previewKind` at fulfilment
  is therefore sound. Echoing `kind` in the reply would be optional extra defence.
- Reading the actual text before reusing the cache is correct against same-size external
  rewrites, and a stale concurrent `set` after a write can't produce a wrong hit, because
  the text is compared.
- Packed decode shares identical clip/asset objects across states, and the runtime edits
  are immutable, so the sharing is safe. The round-trip test covers branches, undo/redo
  and the cursor.
- `windowPlan` clips sources to the window, so envelope x-coordinates stay in [0, 100].

## Future scope (not counted against N6)

- **N7:** live provider calls and the Fish connection (still unconnected; cap 10,000,
  reserved/spent 0), the in-app assistant, and agent proposals. Today MCP reaches only
  service jobs and takes. Agent *edits* to the local multitrack document need a proposal
  and review channel, and the B2 delta format is the natural place for it.
- **N8:** cloud/offline conflicts and history sync. Choose the B2 per-state delta and
  keyframe format with N8 journal replay in mind. Note anchors and receipts must pin
  retained states across retention and compaction.
- **N9:** pronunciation, music and evaluation.
- Measured acoustic output latency and real hardware route changes remain outside N6.
