# Astra — cumulative N6 incremental editing review

## Verdict and priority

**No new reproducible P1/P2 implementation defect found. N6 acceptance remains blocked on native performance and the new candidate's remaining acceptance evidence.** The incremental ownership/certificate design survives source review and independent correctness, failure, collision and collection probes. This is not approval to close N6 or a claim that native editing is faster.

I independently reviewed the cumulative UI/Contract, controller, navigation, model, caches/storage/history, review/receipts/takes/production, Swift playback/import/export, service/Fish/MCP/authentication/recovery and packaging/evidence. Scope includes staged N5 and all unstaged/untracked N6 shipping work, not just the eight files changed since the preceding final manifest. I started with the requested roadmap, incremental gate, final gate, resolution and `studio/AGENTS.md`, and read my own `astra-final.md`. I did not read other current incremental reports. N7–N9 are unfinished future work, not defects merely because N6 does not implement them. Pre-GA backward compatibility is not a requirement.

Source verification at entry and after review matched all **115 files**, including the manifest's exact digest:

`209e265b7bb7cf8c38e830a2b52e4981cbbb54be4d0dd7e5a8d9bc7bed09a239`

Final source verification: **2026-11-17 21:49:54 UTC**. Evidence below is the available snapshot inspected before that cutoff; running drivers were not waited on or polled. Only this report was written inside the repository. Independent probes/logs were confined to `/tmp`. No native build/UI driving, deployment, sharing, credentials, provider calls, feedback or delegation was performed.

## Required gate — actual native editing performance remains unproved

**Blocking acceptance priority:** complete and assess the new native structural runs before carrying forward full verification or calling this correction successful.

The retained `72eb…` baseline result files establish 20 actual removals from 1,950 clips /451 states, ending at 1,930 clips /471 states with empty result errors. Mac publication ranged **5,909–8,147 ms**, settlement median **13,003 ms**, maximum **15,927 ms**. iPhone publication ranged **5,862–6,442 ms**, settlement median **11,403 ms**, maximum **13,018 ms**. These are driver-observed action/publication/settlement intervals, including IPC, scrolling/view work, not codec-only CPU measurements.

At evidence inspection, both `.tools/n6-incremental-structural-{mac,ios}-driver.log` files were empty, and neither `.tools/n6-incremental-structural-{macos,ios}.result.json` existed. The stderr files identify the new manifest; iPhone additionally discloses minimized simulator keyboard and an agent-painted popover. Initialization and builds are not completed stress results. I cannot conclude either improvement or regression from this snapshot.

Reproduction is the checked-in `tools/native_structural_stress.ts`, invoked through pinned Bun with `EXACT_SOURCE_MANIFEST=.tools/n6-incremental-source.json`, host `macos` or `ios`, and label `n6-incremental-structural`. It uses a fresh owned store, seeds the structural history, addresses twenty middle clips, records publication/settlement, checks saved revisions/counts and removed IDs, and invokes undo/redo. The final result alone does not separately assert the intermediate undo revision; existing functional history checks supply complementary coverage.

Feasible next action: inspect both completed results and transcripts, reject errors or missing timings, and require a material native improvement over the retained baseline. If delays persist, profile native file/decoder work separately from resource and view refresh. The encoder still copies pools, constructs pool-content indexes, rebuilds snapshot wrappers and serializes the whole packed archive. It is incremental in state/layout reuse, not constant-time saving or incremental file I/O. Bun microbenchmarks cannot discharge this gate.

## Incremental codec, ownership and retention

`studio/document-codec.ts` has a private `editingProjects` WeakMap associating exact project identities with their decoder context and stored state. Incremental seeding requires a compatible context across known projects. Reuse additionally compares snapshot ID, label, parent and focus identity. A project from a distinct decoded context forces full encoding. JSON cannot provide a WeakMap entry or the internal certificate; both disk and session hydration enter `unpackDocumentForEditingAsync` without a certificate and validate referenced state layouts and asset membership.

Owned editing projects, segment objects/arrays, muted arrays, assets, bins and snapshots are frozen. Current model operations create replacement objects rather than mutating them. Packed records are an internal ownership boundary: the hydration API explicitly requires relinquishing them. The application parses fresh JSON locally and does not expose those packed records. This is not a general promise that an arbitrary caller can retain and mutate its input to the owned API safely.

The seed's pool dictionaries are copied. Canonical digest bucket arrays are copied as well, so preparing an abandoned branch cannot append into the installed document's buckets or allocate its counters. Digest matches compare complete expanded entries; parent deltas retain full checkpoints at the depth bound. State IDs, stacks, clip allocation, assets, timing, ancestry and malformed splices are checked. Branches and source references remain retained, without pruning history to achieve the speedup.

Every prepared compact save creates a new decoder and fresh project getters. It does not install old projects/getters as the new document. The copied seed-layout list is cleared after initializing the new LRU, which evicts beyond four layouts. Segment WeakMap values contain only a bare lineage object and pool reference, not a context or old packed document. Stored-state reuse and shared immutable pool values do not themselves create a chain of old decoder contexts. Session archiving calls `serializeDocumentAsync`, using the same encoder reuse path.

Independent `/tmp/astra-n6-incremental-probes.ts` results:

- Three deterministic random seeds, **120 edits/restores each**, compare every state, stack and current project against a full JSON decode after every save: **360 exact round-trips passed**.
- **70 incremental saves** under forced digest collisions (`Math.imul = () => 0` for the complete scenario), with branches restored to the original: exact full-document comparisons passed.
- Across **60 save generations**, WeakRefs to the obsolete original-state project objects were all collected after Bun collection, while the newest document retained 61 history states: **0/60 old project objects retained**. This is a narrow Bun collection probe supporting the closure review, not a native heap bound or a proof about all application-held references.

The frozen regression suite additionally covers 20 removals at the specified 1,950-clip structural scale, getter-backed states, historical references, branch restoration, external malformed inputs, abandoned preparation and foreign archive contexts.

## Writes, read flights and malformed replacement files

`studio/app.ts` prepares before atomic publication and installs the compact cache only after successful publication. Project mutations serialize through `project.lock`. After atomic success it invalidates the read flight and installs the exact serialized text/document pair. `ExactReadFlight` shares only overlapping reads; completed reads inspect bytes again. Both pre-decode and post-decode freshness checks retry an invalidated read. Old completion/cleanup is identity-qualified, so it cannot erase a newer flight. Exact-text caching does not mistake equal-size replacement files for the old archive.

The actual app-answer race regression delays a resource's captured old bytes until after a newer edit publishes and confirms it returns the new project. The cache tests separately check old decode completion and old invalidation against a newly installed entry.

Independent `/tmp/astra-n6-save-race.ts` used an actual serialized lock mock and the real `answer` entry point. Two overlapping `setGain` calls were issued, with the first atomic write forced to fail. The first returned failure; the second succeeded; disk contained exactly one new state, the original gain remained intact, counters were correct, and the cached project equaled disk. Replacing that file with malformed current-version JSON then caused the next edit to fail without altering its bytes. A prior internal certificate did not authorize the replacement JSON. These are in-memory storage fault probes, not operating-system crash/power-loss tests.

## Cumulative cross-layer assessment

The Contract preserves the wide library/score/detail arrangement, narrow route pushes, addressable passage/review/receipt/history navigation, native menus, modified shortcuts and keyboard Done affordances. Focus, playback and explicit range are separate. One root transport and native ticket ordering protect audition handoff; returning parks the episode paused. Source/revision-qualified answers and drag commits prevent stale preparation or gesture results being applied to a different episode/revision. Review comments use captured ownership/version; production draft editors initialize their owner before accepting input.

History Before/After uses a shared parent/revision union extent with silence where needed. Changed clip IDs feed waveform priority before lane limits. Waveform envelopes remain explicitly source envelopes, not summed PCM. I inspected the retained final hour/whole Mac capture: the changed Speaker 2 is first, focus caret and envelopes are visible, and A/B controls are reachable. That capture belongs to the preceding freeze, not fresh visual verification of this binary.

Review preflight stores the exact package before transmission. Acknowledged snapshots remain distinct from later comments. Retry, explicit rejection, uncertain delivery and server-side retirement fencing remain coherent. Local take adoption and explicit revision-checked cloud choice remain separate. Missing references fail honestly rather than substituting unrelated audio. Draft/cast changes invalidate prepared identities; production uses transactional reservations and retains uncertain paid submission outcomes.

Swift uses a preallocated audio ring with serialized production and a shared playback/export mixer. Source offsets, overlaps, gain smoothing, silence, bounded file readers and normalization locking remain intact. Native downloads stream into app-owned staging, validate format/duration/edges, then publish. Service downloads use unique partial paths; processing retry reuses completed raw audio without another submission. Export errors and canceled delivery remain recoverable. Source review and scripted tests do not establish acoustic quality, physical-device latency, interruption endurance or long MP3 throughput.

Authentication retains constant-time pairing checks, random expiring browser nonces and origin checks. OAuth retains state/expiry/issuer checks. MCP exposes the existing fifteen tools with schema-checked generation/retake requests and credit reservations. The pairing token is captured at service creation: changing its file is not hot rotation, and restarting clears in-memory sessions. I do not reproduce a surviving-session rotation defect under that implementation.

Manifest comparison confirms no backend shipping source changed since `72eb…`; the eight changed/new entries concern the codec/app integration, read flights, tests and structural driver. The source-only Coolify bundle excludes test helpers, and bootstrap/native launchers retain pinned dependencies and source verification. The existing deployed smoke remains relevant to the unchanged backend; it does not validate the new frontend.

## Nonblocking follow-ups and objections

**P2, before live-provider acceptance — corrupt retained provider artifacts.** Independently confirmed in source: `downloadMedia` publishes any nonempty completed stream without requiring agreement with declared length; `Worker` thereafter reuses an existing `.download` file. If it is complete-looking but corrupt/unprocessable, retries repeatedly process it, and resume provides no explicit re-download of that same paid result. This is a real recovery limitation, distinct from the fixed destructive retry of good retained bytes. Retain the artifact for diagnosis and add an explicit re-download/reprocess path using the retained result/task, without re-submitting generation; test an early-ending body and recovery with one paid submission. It is nonblocking for this fixture-only N6 correction, but must precede live-provider acceptance in N7.

**P3 — timing tolerance hardening.** Split timing now derives its source cut from the rounded timeline cut. I found no newly reproduced valid-archive rejection in the independent randomized/chained scenarios. Model, codec and playback use slightly different rounding/tolerance boundaries; unify those around sample units and add chained adoption/ripple/trim/split boundary regressions. Do not label the theoretical zero-margin concern a reproduced corruption.

The earlier default-five-second structural test timeout is addressed by an explicit 30-second allowance without removing assertions. My ordinary independent full run now passes. This test-only change is acceptable; it is not a native performance fix.

I object to closing the performance gate using prototype timings, completed builds, the previous strict green, or eventual typing durability. Likewise, no acoustic/live-provider claim follows from repeated bundled sources, and no migration requirement should be added to this pre-GA review.

## Evidence and remaining acceptance

| Evidence | Exact observed scope |
| --- | --- |
| Independent pinned Bun `test service` | **130 pass, 0 fail, 1,415 assertions, 29 files**, 8.77 s; `/tmp/astra-n6-incremental-data.log` |
| Independent pinned TypeScript `tsc --noEmit` | Exit 0; `/tmp/astra-n6-incremental-types.log` |
| Supplied frozen data/types/Contract | 130/1,415 green; types clean; Contract `[]` with the new manifest |
| Independent additional probes | 360 randomized all-state round-trips, 70 collision saves, 60-generation project collection, failed/concurrent save and malformed replacement checks described above |
| New Mac and iPhone simulator builds | Both completed; logs carry `209e…`, client generation `89de4a9ad89b8db662ab0507`; no Metal toolchain/platform accent notes remain disclosed |
| New structural native results | **Unavailable at cutoff**; drivers started, no completed result files |
| Previous `72eb…` functional suites | Mac **51 pass +1 iPhone-only skip**; iPhone **52 pass** |
| Previous strict iPhone report, read in full | **52 pass, 0 failures, 0 findings; 54 largest-text screens**, relaunch passed; keyboard-minimization and scaled-wide-screen limitations disclosed |
| Previous native delivery fixtures | Mac/iPhone Send and lost-response recovery: **1 pass each, four completed runs**; shared-fixture failed iPhone attempt is historical and not erased by the isolated rerun |
| Previous separate-workspace build | Completed development Mac app; cached registry reuse, not an empty-machine bootstrap |
| Unchanged backend deployed smoke | Existing log: authenticated **200**, cap **10,000**, reserved **0**, jobs **0**, Fish disconnected, invalid cookie **401**, absent-episode review **404**, **15 MCP tools**, no provider calls |

Remaining gate: completed native structural timing showing actual improvement on both hosts; then new-manifest full native suites, strict iPhone/accessibility/relaunch verification, current captures, isolated Send/recovery fixtures, separate-workspace build, all three independent cumulative reviews and resolutions, and the required distribution/publication evidence. No prior green is transferred wholesale to this candidate. Backend redeployment is not made necessary merely by this frontend-only correction.
