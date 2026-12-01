# Independent cumulative review — N6 workspace candidate

Reviewer: Astra. Review date: 2026-11-17. Disposition: **changes required** for the two reproducible defects below; current-source native acceptance is also incomplete. This is a cumulative project review, not a review limited to the N6 diff.

## Source and review boundary

The frozen manifest is `.tools/n6-workspace-source.json`, SHA256 **693d69395aac440af4d59a2049b6cf1111f47267ecc73290677e0b09ec37b02a**, covering **116 first-party files**. Initial verification matched the manifest hash and every listed file. Final verification with `python3 tools/source_fingerprint.py --manifest .tools/n6-workspace-source.json` also matched, including the current first-party file set. No candidate source or index changes were made.

I read the execution roadmap and N6 workspace gate, then inspected the cumulative application contracts and resources, data/model/history/archive implementation, native audio engine and playback bridge, production/take/review flows, backend worker and Fish MCP integration, delivery persistence, deployment configuration and scripts, service tests, native test contracts, and acceptance/stress tooling. I inspected existing captures and logs critically. I did not read other reviewers’ reports for this candidate.

N7–N9 remain authorized future work. Cross-device synchronization, later production-scale validation and retention policy work are not treated as already-delivered features or newly invented N6 gates. No backwards compatibility requirement is imposed. Missing media recovery and preservation of local edits, however, affect existing opening/listening/editing paths today.

## Findings requiring correction

### P1 — A delayed archive activation can replace newer edits and subsequently erase their history

**Locations:** `studio/app.ts:60`, `studio/app.ts:378–382`; analogous preloaded-document activation at `studio/app.ts:349–351` and `studio/app.ts:580–584`. Archive replacement is at `studio/app.ts:98–103`.

`openSession` loads and decodes the saved document before acquiring the project lock. `activateDocument` subsequently takes that lock but installs the supplied document without checking whether the same episode has become active or acquired newer edits in the meantime. The lock serializes writes; it does not make the preloaded document current.

**Independent reproduction:** I used the real application answer handlers with an in-memory Storage implementation and a serialized lock. A temporary probe held the first archive read after capturing its bytes; it did not use native UI or network.

1. Start on episode B, with episode A saved at revision 0, gain 1.
2. Begin `openSession(A)` and hold its archive read.
3. Independently complete `activateRoute` to A, then `setGain(A, clip 1, 0.25)`.
4. Confirm A is revision 1 with gain 0.25.
5. Release the first open. It reports success and replaces A with revision 0, gain 1.
6. Switch to B and back to A. A now has only one state and gain 1: the later archive operation has overwritten the temporary archive containing the newer edit.

The probe observed all activation/edit replies as successful. Before the delayed completion: `{source:"local:A", revision:1, gain:0.25}`. After it: `{source:"local:A", revision:0, gain:1}`. After switching away and back: `{states:1, gain:1}`.

**Impact:** A slow saved-session open can silently roll back work performed after another navigation activates that episode. A subsequent ordinary navigation can remove the recoverable history as well. This is a durable local data-loss path, not merely a stale panel or unwanted navigation. I reproduced the handler interleaving; I did not claim to reproduce its timing through native gestures.

**Practical fix:** Resolve the target identity and select the authoritative document inside the project lock. If that identity is already active, preserve its latest document. Otherwise read the latest registered archive under the lock. A newly downloaded document must also yield to a current or saved document that appeared while the download ran. An intent ticket can suppress obsolete navigation, but does not replace this data-preservation rule. Add a regression covering delayed archive read, alternate activation, edit, late completion, and switch-away/reopen durability.

### P2 — Missing cached recordings cannot be repaired through existing open/listen paths

**Locations:** `studio/app.ts:105–115`, `studio/app.ts:349–351`, `studio/app.ts:580–583`; cached-state presentation and merging in `studio/takes.ts`.

`candidateFor` treats an `asset` metadata object as proof of cached media and returns immediately. It does not check whether its file exists. Episode opening similarly validates and rejects an existing active/saved project with missing media instead of repairing it. The latest-download path bypasses the recording download for an existing identity. Take presentation uses asset metadata to label the take as cached, and refreshing remote metadata retains that asset object.

**Independent reproduction:** A second temporary in-memory probe supplied a generated episode document and a succeeded original-take cache entry with a local WAV path, but omitted the WAV. The fetch stub counted attempted requests and would throw rather than perform network access.

- The take panel reported the take as cached.
- `openProduction` failed with “A recording used by this episode is unavailable on this device. Restore or download its audio before editing.”
- An isolated candidate audition failed with “Audio for this listening target is unavailable on this device. Restore or download its recording.”
- There were **zero fetch attempts**, and the document remained unchanged.

The unavailable route offers retrying the open or returning to the current episode, but neither repairs this state. The error asks the user to download audio that these existing paths will not re-download. This can occur after an incomplete restore or external removal of a cached recording; it does not depend on implementing future automatic eviction.

**Practical fix:** Separate metadata presence from verified local availability. Provide an explicit repair path that downloads the missing immutable job recording identities while retaining the local document, full history, notes and take adoption. Do not reconstruct the edited episode from the latest cloud choices. Missing candidate media should also fall through to safe re-download. Refresh playback readiness after repair and avoid “Available offline” when the local file is absent. Imported media needs an honest unavailable/relink treatment. This is local media recovery, not a requirement to implement N8 synchronization or N9 retention now.

## Independent checks performed

I ran these 12 pure/data test files: `document-cache`, `document-codec`, `document-flight`, `document-incremental`, `document-save`, `workspace-cache`, `workspace-rows`, `audition-wave`, `audition-history`, `editing`, `history`, and `workspace`, all under `service/` with the `.test.ts` suffix.

Result: **45 passed, 0 failed, 811 assertions**. The available shell Bun was **1.3.7**, so this independent run is not represented as the project's pinned-runner full-suite result. `bun run typecheck` also exited successfully. The two controlled probes described above independently exercised application handlers, serialized locking, missing files and durable reopen behavior. Their scripts were written outside the repository in `/tmp`.

The passing tests substantiate useful changes: sibling-save content identity, archive round trips and branching, compact history, landed-write error invalidation, memoized workspace rows, and audition/history interactions. They do not cover the stale activation interleaving or missing-media repair demonstrated above. JavaScript test timings are not native performance measurements.

I did not run native builds, native tests, UI drives, provider calls, deployments, sharing, or authenticated network checks. I did not read secrets. The only repository file written for this review is this report.

## Candidate evidence and limitations

The workspace data log records **136 passing tests and 1,440 assertions** across 30 files. That is inspected candidate evidence, not a full suite I independently reran. Both workspace native build logs identify the exact manifest and complete successfully. The iOS log is an **iPhone simulator** build/install, not a physical-device acceptance result. Neither log substitutes for the separately required clean-workspace package/build acceptance.

I read the sequential timing result files **once**, at cutoff **2026-11-17T22:57:59.091160+00:00**, without polling afterward:

- **Mac small control:** exact candidate hash; 100 clips/1 state initially, 20 actual removals, 80 clips/21 states finally. Publication upper median **177.23 ms**, maximum **294.68 ms**; full settlement median **1,767.23 ms**, maximum **2,883.50 ms**. Undo/redo revisions 19/20; archive 38,392 bytes; no reported errors.
- **Mac structural fixture:** exact candidate hash; 1,950 clips/451 states initially, 20 actual middle removals, 1,930 clips/471 states finally. Publication upper median **519.08 ms**, maximum **744.35 ms**; full settlement median **5,611.72 ms**, maximum **6,653.50 ms**. Undo/redo revisions 469/470; archive 1,248,473 bytes; no reported errors.
- **iPhone structural fixture:** result absent/pending at that cutoff.

The driver checks actual removals, revisions and intermediate undo/redo rather than merely counting taps. Both completed results mark the fixtures synthetic and record zero provider calls. Publication is host-observed atomic-file publication; settlement includes automation, IPC and resource/view refresh. These are not isolated CPU measurements or an ordinary-use SLA. Structural publication remains subsecond, but complete settlement remains several seconds. This evidence does not establish that the earlier 5–9-second settlement issue has disappeared, nor does it support subtracting the small control to infer CPU cost. I impose no new arbitrary latency threshold.

The earlier old209e Mac/iPhone/strict results and 54 captures are historical. I inspected the old Mac takes capture, the historical iPhone numeric-keyboard capture, and the workspace prototype Mac screenshot. They provide useful design context but do not prove this manifest's layout or behavior. The prototype also differs from current labels/layout. The new acceptance script is a plan, not proof of execution.

At this cutoff, **current-source full native suites, strict iPhone checks, four isolated Send/recovery fixtures, current captures, separate-workspace build, and AppDrop remain unverified/pending**. These are the existing N6 gate items, not extra requirements introduced by this review. The backend is unchanged; the prior authenticated public smoke remains applicable as historical backend evidence, but I did not independently repeat it or consume provider credits.

## Cumulative implementation assessment

The candidate makes substantive correctness and cost improvements. Save-reference reuse checks serialized content identity, protecting siblings that share revision numbers. Exact-text document caching and invalidation after a write lands then throws avoid trusting stale in-memory state. History uses interned content, bounded checkpoints and a bounded expanded-state cache while retaining branch semantics. Workspace score rows reference shared clip data; waveform memoization depends on immutable inputs and bounds retained parsed samples. These are appropriate responses to realistic archive size, rather than merely shrinking the test fixture.

The native implementation has a single serialized playback owner, ordered requests, source-aware rebuilds and bounded audio resources. Audition has separate listening identity and parked return state. Review delivery freezes package content and versions, persists attempted delivery and receipts, and fences resolution against changed/absent targets. The backend retains durable job reservations, handles uncertain submissions conservatively, bounds processing/download work, and keeps publishing explicit. I found no additional independently demonstrated blocker in those inspected paths. This is not a claim of fresh audible verification, physical-device validation, or exhaustive concurrency correctness.

The desktop three-pane model and phone-specific sheets/transport expose a coherent editing and listening workflow in source. Current captures and native execution are still necessary to establish actual focus, keyboard, scroll and transport behavior for this freeze. Exact audition and note delivery have encouraging implementation and historical test coverage, but their pending candidate fixtures must not be silently inherited from old209e.

## Design improvements — separate from blockers

- Continue reducing repeated passage/direction/volume/take descriptions in the detail pane through disclosure and hierarchy. Preserve equivalent phone actions and clear current-versus-candidate listening identity.
- Consider narrower metadata refreshes for note typing and similar lightweight changes. Cached geometry helps, but it does not alone prove that refreshing a large workspace resource is cheap in native presentation.
- Keep waveform and passage language honest about peak-envelope and source-time precision; do not imply word-aligned transcript editing from approximate visual envelopes.
- Keep the visible Last 3/All take filter distinct from future on-disk retention policy. The latter belongs to the remaining roadmap and is not an N6 defect merely because the display filter exists.

Approval should follow correction of the two demonstrated defects and completion of the already-specified current-source N6 acceptance evidence. N7–N9 remain unfinished future work, not implicitly approved by this review.
