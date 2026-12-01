# N6 incremental editing candidate — Fable cumulative review

Independent full review of the N6 incremental editing candidate, written 2026-11-17
between 15:47 and 16:05 CST. Both native structural drivers completed while this review
was in progress; their results are assessed below exactly as they stood at cutoff.

## What I verified and how

- Manifest `.tools/n6-incremental-source.json`: SHA-256 of its exact bytes is
  `209e265b7bb7cf8c38e830a2b52e4981cbbb54be4d0dd7e5a8d9bc7bed09a239`, matching the gate.
  All 115 recorded hashes matched the files on disk before I started and again after this
  report was written (0 missing, 0 mismatched). This report is outside the manifest.
- Change set relative to the reviewed `72eb…` freeze (111 files), by hash comparison of the
  two manifests: four files changed (`studio/document-codec.ts`, `studio/document-save.ts`,
  `studio/app.ts`, `service/document-codec.test.ts`) and four added
  (`studio/document-flight.ts`, `service/document-flight.test.ts`,
  `service/document-incremental.test.ts`, `tools/native_structural_stress.ts`). Every other
  file, including `app.contract`, `model.ts`, `workspace.ts`, `audition*.ts`, `takes.ts`,
  `navigation.ts`, `review.ts`, `production.ts`, `recording-download.ts`, the three Swift
  modules, every `service/*.ts` source, the Dockerfile, deploy files and `tools/native.sh`,
  is byte-identical to the copy I read end to end for `fable-final.md`. My cumulative
  findings on those files therefore carry forward unchanged and are not restated except
  where this candidate changes their consequences.
- Read in full on this freeze: the eight changed/added files, `model.ts`, `workspace.ts`
  and the `app.ts` storage, edit, history, session-archive and activation paths; the
  incremental gate, final gate, resolution and `studio/AGENTS.md`; the N6 incremental logs
  (`n6-incremental-{targeted,prototype-tests,frozen-data,frozen-contract,frozen-types,
  mac-build,ios-build}.log`), the two retained `72eb…` structural baselines and the two new
  structural results with their driver logs, stderr and init logs.
- Ran nine throwaway Bun probes in `/tmp/fable-incr-probe` against the frozen sources
  with the pinned Bun 1.4.2 (results below). No repository file changed, no UI was driven,
  no native build, deploy, share, provider call, credential read or SDK feedback took place.
  I did not read the other reviewers' current `*-incremental.md` reports.

## Verdict

The correction does what the gate requires of it: on this exact manifest, native
publication of a structural removal at 1,950 clips / 451 states dropped from roughly
6–8 s to under 0.8 s on both hosts, and full settlement roughly halved. All 20 removals,
471 retained states, 1,930 clips, undo/redo and the archive byte size match the baseline
runs. The owned-input reuse path, the per-save getter rebinding, the four-entry LRU
reseeding, the flight invalidation and the abandoned-prepare isolation all check out at
source level and under my probes.

I found **one P2 defect in implemented scope** that is a genuine ownership hole in the new
codec (a lineage token shared across sibling save branches can silently persist another
branch's clip content). It is not reachable through today's `app.ts` call paths, so it does
not reproduce in the app, but it is cheap to close and should be closed before the next
freeze rather than carried. There is **no P1**.

**N6 remains open on evidence**, and on one performance decision that is the user's to
make: settlement after a removal is still 5–9 s on Mac and 5–6.5 s on iPhone, and that
remaining time is not in the codec at all. Details and a feasible fix are in P2-B.

## Source-level verification of the gate's claims

Each claim was checked in `document-codec.ts` and `app.ts`, not taken from the brief.

- **Owned editing snapshots are immutable.** `decoder(v,editing=true)` freezes bins, bin
  points, assets, asset lists, every segment (including shifted copies), every expanded
  layout array, `muted` (after a defensive slice) and the project and snapshot objects
  (`:103–128`). Probe: a cold editing decode of the 1,950-clip fixture yields 1,946 of
  1,946 surviving segment objects with identical identity across a save. No in-place
  mutation of project arrays exists anywhere in `studio/*.ts` (grep for push/splice/sort/
  reverse and field assignment; the only hits are on locally built arrays).
- **Reuse certificate is internal and never derived from JSON.** `Certificate.states` is a
  `Set<StoredState>` of the exact objects the encoder returned from `editingProjects`
  (`:53–54`), and `prepareEditingSave` hands it to a decoder over the in-memory `packed`,
  not over the parsed body (`:140`). `unpackDocumentForEditingAsync` (the external read
  path in `decodeDocumentText`) never receives a certificate, so every state of an external
  file goes through the `checked`-keyed asset/segment bounds validation (`:125`).
- **Reuse requires exact identity.** `state()` reuses only when the project object is
  registered to the *same* context as the seed and the stored id, label, parent and focus
  object match (`:54`); `encoder` refuses a seed unless every registered project in the
  document belongs to one context (`:27–28`). Mixed contexts fall back to full encoding;
  the test at `document-incremental.test.ts:38` covers this and my probe agrees.
- **Every save rebinds getters.** `prepareEditingSave` calls `d.state()` for all states,
  reused or not, so the returned document's projects close over the new decoder only
  (`:141`). Probe (150 consecutive saves on the 1,950-clip fixture with a
  `FinalizationRegistry` on each superseded document and `Bun.gc(true)` every 30 saves):
  150 of 150 old documents collected; heap delta 2, 3, 3, 3, 3 MB at the five sample
  points. No decoder, context or pool dictionary accumulates.
- **Four-layout LRU seeding does not pin arrays.** `expanded` is seeded from
  `certificate.expanded` and the list is then cleared (`:99–102`); the encoder filters the
  seed to layouts still present (`:80`). Seeded arrays are frozen segment arrays that hold
  no reference to any decoder.
- **Segment records carry only `{lineage, ref}`** (`:23, :105, :116`). True, and that is
  exactly where the P2-A hole is.
- **Distinct archive contexts fall back to full encode; abandoned prepare cannot mutate
  pools or buckets.** Pools are shallow copies (`:29`), `canonical` buckets are copied with
  `slice()` (`:39`), `nextRef` is recomputed from the copy, and `byState`/`depths` are
  per-encoder. Tests at `document-incremental.test.ts:30` and `:38`; my probes agree.
- **Read flight.** `ExactReadFlight` shares only overlapping reads; `readDocument` checks
  `current()` after the file read and again after decode, and re-reads on invalidation
  (`app.ts:25–35`). `writeDocument` orders atomic write → invalidate → install
  (`:38–44`). The window in which a stale flight could `load()` an old body after `install`
  does not exist: the `current()` check and the `load()` call are in the same synchronous
  run. The only residual cost is one redundant cold decode when a read lands between the
  atomic write and `install`; correctness is unaffected. All four flight tests pass.
- **Session archive uses the incremental path.** `archiveSession` →
  `serializeDocumentAsync` → `encodeForEditing` with the installed seed (`app.ts:98–104`,
  codec `:137–138`). Probe: 5–7 ms in Bun for the 471-state document.
- **Format unchanged.** Version 4, same byte size (1,248,473) as the baseline archives.

## Native structural evidence on this manifest

Both result files carry manifest `209e26…`, `errors: []`, 471 states, 1,930 clips, no
native budget/heap diagnostics in logs or stderr.

| Host | Baseline `72eb…` publication (min/median/max ms) | New publication | Baseline settlement | New settlement |
|---|---|---|---|---|
| Mac | 5,909 / 6,652 / 8,147 | **383 / 620 / 763** | 11,133 / 13,003 / 15,927 | **5,223 / 7,193 / 8,839** |
| iPhone | 5,861 / 6,228 / 6,442 | **403 / 453 / 605** | 10,550 / 11,404 / 13,017 | **5,079 / 5,322 / 6,501** |

Publication improved about 10× on both hosts; settlement improved about 1.8× (Mac) and
2.1× (iPhone). This is a real native improvement on the new source, not a relabel.

Two evidence caveats (E1, E2 below): the two new runs executed concurrently on the same
Mac (both init logs 15:45, both results 15:50), whereas the baselines ran sequentially
(Mac 15:10–15:18, iPhone 15:28–15:35), so the new numbers are if anything pessimistic;
and Mac settlement trends upward across the 20 edits (5.2 s → 8.8 s) while iPhone stays
flat, which is unexplained and should be re-measured alone.

## Findings in implemented scope

### P2-A — shared lineage token lets a sibling-branch segment silently persist the wrong clip content

`clipRef` reuses a segment's stored pool reference whenever the segment's recorded lineage
equals the seed's lineage and the ref exists in the seed's pool (`document-codec.ts:38`).
The lineage token is created once at cold decode and inherited by every later generation
(`:80`, `:99`), including *abandoned* sibling generations. Two sibling saves prepared from
the same installed document allocate the same next ref (`Object.keys(records).length`,
`:25`) for different content. A segment object decoded from one sibling therefore carries
a `{lineage, ref}` that, in the other sibling's pool, names different content.

Reproduction (codec API, `/tmp/fable-incr-probe/p1g.ts`): from one cold editing decode,
prepare save F (clip 2 gain 0.123) and save S (clip 2 gain 0.321); both allocate ref `2u`.
Commit onto S a project whose clip 2 is the frozen segment object from F (in-memory gain
0.123). `prepareEditingSave` succeeds; the archive's current state and the returned
post-save document both report clip 2 gain **0.321**. The edit is silently replaced by the
other branch's content with no error. When the colliding content belongs to a different
clip id, the post-pack decoder refuses with "This history archive is incomplete"
(`p1c.ts`), which protects the file but rejects a valid edit with a misleading message.

Reachability today: not through `app.ts`. Every edit derives its project from the document
installed in `documentReads` inside the project lock; abandoned compact documents are
dropped; session and race-path decodes create their own lineage. The reviewed test suite
cannot hit it. But the codec exposes no guard, the gate text presents the lineage token as
the ownership proof, and N7's proposal/accept work will route foreign-origin segments into
the editing chain, so this is the moment to close it.

Fix (small, no format change): record the pool *content identity* instead of a lineage
token: `segmentRecords.set(result,{ref:entry[0],content:v.clips[entry[0]]})`, and in
`clipRef` reuse the ref only when `clips[known.ref]===known.content`. Pools are shallow
copies, so identity survives across generations of one chain and necessarily fails across
sibling branches or foreign archives; the `lineage` field and `Certificate.lineage` can then
be deleted. Add the `p1g` scenario as a regression asserting the archived gain is 0.123.

### P2-B — settlement after a structural edit is still 5–9 s, and none of it is in the codec

With publication at ~0.4–0.8 s, the remaining 4.5–8 s per removal is the post-save
refresh: `mutation saved … refreshes project, workspace, takePanel, navigation`
(`app.contract:540`). Probes on the 1,930-clip project in Bun: `prepareEditingSave`
7–9 ms; `buildWorkspaceAsync` 69–82 ms (full rebuild because the project identity changes
every save); the workspace view serialized for IPC is **3.12 MB per refresh**, of which
`scoreRows` is 2.16 MB because each row embeds its full clip including the SVG envelope
path, `clips` is 0.88 MB and history 85 KB. On the native hosts that payload is
re-serialized, transferred and re-rendered as a ~1,930-row score on every edit; that, not
codec CPU, is what the host-observed settlement now measures.

Whether 5–9 s settlement is acceptable for N6 is the user's decision; the incremental gate
only says latency "remains an open gate". If it is not, the feasible next correction is in
`workspace.ts` and the view, not the codec: (1) memoize audio rows per frozen `Segment`
identity (1,946/1,946 segment objects survive a save, per probe) so a removal rebuilds
one row, and compute `tracks`/`samples` once per build rather than per 24-clip chunk;
(2) stop re-sending unchanged envelopes: key `scoreRows` by segment identity/revision and
send paths only for new rows, or keep `scoreRows` as ids resolved client-side. Both keep
the current `app.contract` surface. Measure with the same structural driver.

### P3 — residual items in the new code

- After a cold open, `canonical` is empty for the whole editing session, so a restored-and-
  re-edited state that reproduces an existing layout allocates a new layout ref instead of
  deduplicating against pre-existing ones (`:39`, `canonicalRecords` is set only by
  encoders). Harmless growth, bounded by edits; seed `canonical` from `v.layouts` digests
  lazily if it matters.
- `pool()` re-stringifies every existing pool record on every save to rebuild the
  content index (`:33`): ~300 KB of JSON per save at this scale. Fine today; cache the
  content map on the context alongside `canonical` if pools grow.
- The ownerless-`showId` normalization paths (`app.ts:31–33`, `:57`) spread frozen
  projects, which materializes every layout and bypasses the cache on every read. Pre-GA
  legacy only, per the roadmap; not a gate item, but `activateRoute` should write the
  normalized document once rather than normalizing on each read.
- The timing-invariant margin from my final review now surfaces as a *refused save*
  ("This history archive is incomplete…") rather than an unopenable file (`p5.ts`:
  a 3-sample drift is rejected at `prepareEditingSave`). That is the safer failure mode,
  but the message blames the archive for a model rounding problem. Still queued N7 with the
  corrupt-artifact recovery item; I re-evaluated both and neither blocks N6.

## Evidence objections

1. **E1 — concurrent structural runs.** The Mac and iPhone incremental drivers ran at the
   same time on one machine; the baselines ran one after the other. The improvement claim
   stands (the confound can only inflate the new numbers), but the absolute settlement
   figures should not be quoted as the candidate's latency until each host is measured
   alone, as the baselines were.
2. **E2 — Mac settlement drift.** Mac settlement rises monotonically from 5.2 s (edit 1)
   to 8.8 s (edit 19) while iPhone is flat at 5.1–6.5 s. Possible causes: host load from
   the simultaneous iPhone run, or a per-state cost in the wide layout. A solo rerun
   resolves which; if the trend survives, it is a growth bug.
3. **E3 — all other native evidence is for `72eb…`, not this manifest.** No full Mac or
   iPhone functional suite, strict iPhone verify, native Send/recovery fixture, capture,
   typing stress or separate-workspace build exists on `209e26…`. The gate already says
   these follow; none may be inherited.
4. **E4 — backend.** Every `service/*.ts` source is hash-identical between `72eb…` and this
   manifest, so the 15:13 deployment smoke (`.tools/n6-final-service-smoke.log`) remains
   valid for the deployed image. The AppDrop share and README refresh are still absent.
5. **E5 — data run.** `.tools/n6-incremental-frozen-data.log`: 130 pass, 0 fail, 1,415
   assertions, 29 files, 8.8 s on this manifest; TypeScript clean; Contract compile `[]`.
   The new `document-incremental` test's in-process structural saves were 6–13 ms. I did
   not rerun the suite; the four targeted probes above exercise the same code paths.

## Cumulative scope not changed by this candidate

Because the remaining 107 files are byte-identical to the `72eb…` freeze, the following
stand as previously verified in `fable-final.md`: wide Mac library/score/detail and narrow
pushes; native menus and keyboard operations; navigation identities and cold links; the
audio model and single transport owner; history A/B with changed-lane priority and union
windows; review notes, receipts, delivery preflight and lost-response reconciliation; takes
adoption and ripple; production drafts and cast; `StudioAudio.swift` download validation,
`AudioEngine.swift` and `LiveAudio.swift`; the service's reservations, bounded downloads,
retained-artifact retry, nonce sessions and 15 MCP tools; Fish disconnected with no spend;
Dockerfile and ingress. The P2/P3 items from that report (After-view speaker priority,
history-strip tint, duplicate VoiceOver stops, per-call script re-parse, README build 8)
are unchanged and still open as non-blocking.

## Future scope (not N6 defects)

N7 providers/assistant/proposals, N8 cloud sync and conflicts, N9 pronunciation/music and
long-form quality remain unfinished future work. Note for N7: proposal acceptance will be
the first in-app path that commits segments not born in the installed chain, so P2-A should
be closed before that work starts.

## Final verdict, counts and remaining gate

- **Verdict:** no P1. One P2 codec ownership defect (P2-A) with a reproduction and a
  one-line-shaped fix; one P2 performance decision (P2-B) that belongs to the user, with a
  measured breakdown and a feasible next correction outside the codec. The incremental
  save correction itself is correct, GC-clean and genuinely faster natively.
- **Evidence counted green on `209e26…`:** data 130 tests / 1,415 assertions; TypeScript
  clean; Contract `[]`; completed Mac and iPhone native builds; Mac structural 20/20
  removals, publication median 620 ms, settlement median 7.19 s; iPhone structural 20/20,
  publication median 453 ms, settlement median 5.32 s; both with 471 states / 1,930 clips
  and correct undo/redo. My probes: 150-save heap flat and all old documents collected;
  codec save 7–9 ms, workspace rebuild 69–82 ms, view payload 3.12 MB in Bun.
- **Remaining gate:** decide on P2-A (recommend fixing now) and on the settlement bound
  (P2-B); rerun each structural driver alone; then full Mac and iPhone suites, strict
  iPhone, all four isolated Send/recovery fixtures, current captures, typing stress,
  separate-workspace build, AppDrop and README on this or the next manifest; the other two
  cumulative reviews and their resolutions.
