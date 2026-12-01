# N8 review corrections — native acceptance pending

Fable, Astra and Opus each reviewed the entire cumulative project independently on
`review-source.json` (217 files, `96470d2a…f3f1`). Their reports remain unchanged.
The parent implemented the corrections; no additional delegation was used for fixes.
No commits or index changes were made. The user's Mac process 11595 was preserved.

## Correctness and recovery

- **Astra A1 / Opus F1:** a comparison records its publication base. It can authorize
  replacing the remote version actually compared, or the already-integrated local base;
  refreshing discovery never substitutes an unheard head. Adoption retains that base
  and real merge parents. Three source regressions cover arrivals before comparison,
  between comparison and adoption, and after adoption. Each preserves the third head,
  then proves that explicitly comparing/merging that head permits a correct publication.
  The native fixture now adds a third arrival, Refresh, adoption and Share in that order.
- **Astra A2:** pending/receipt contexts use delivery plus note ID within its immutable
  exact payload, rather than the note's original device-local revision number. Staging,
  acknowledgement, history import, validation and receipt listening use the same keys.
  The regression combines two original revision-1 notes with different timing, loses
  the Send reply, resolves delivery and reopens a cloud archive; both complete audio
  plans match their pre-Send plans and payload bodies remain unchanged.
- **Astra A3:** imported history advances the numeric clip allocator using both archives,
  including clips deleted from the current remote timeline. A duplicate/delete history
  adopts, restores and splits again without reusing its old ID or failing serialization.
  Sync adoption also preserves shared passage IDs after merge decisions; ordinary local
  duplication/split still allocates fresh IDs. The additional source regression checks
  a remote import, adoption, and a subsequent local duplicate.
- **Opus F2:** sync adoption/open/copy/restore hold project then review writer locks.
  Recovery uses the same order, and roll-forward merges only its episode's review entry
  into the latest review file. A termination regression proves an unrelated episode's
  later acknowledgement survives recovery.
- **Fable A1:** restore points are canonicalized under the actual local device before
  saving. Restoring them reuses retained origins rather than importing a second local
  history under a cloud identity. The regression asserts exactly one new restore state.
- **Opus F3:** independent end extensions do not invent an episode-length decision.
  Clip ends determine the required extent; agreed/unchanged trailing padding survives.
- **Opus F4 / Fable B2:** publication state reads are inside the lock's try/finally,
  including corrupt-state errors. The regression reacquires the same actual serial lock.
- **Opus F6:** resolving a successfully published lost reply clears merge parents just
  like normal success. Unpublished results keep their real ancestry.
- **Parent cold-link check:** an addressed Sync comparison now loads its requested branch
  on a cold launch instead of showing an empty comparison until the user browses back.
  Failure has a clear retry action; cached branches still support offline comparison.

## Native workflow and presentation

Conflict cards identify speaker, timestamp and passage. Gain is shown as percent/dB;
performance/timing uses readable start and duration. Chosen sides have visible text,
there is a decision count, and Keep both has a native test target. History comparison
has an accessible seek slider. Its A/B regression now pauses and seeks to a known 0.4 s
before switching, instead of assuming a wall-clock upper bound under host load.

The first candidate full Mac run passed 58 workflows with one history-test failure and
one iPhone-only skip: the failed 0.8 s upper bound observed 0.885 s after a real-time wait.
Its addressed-deletion regression passed. The old strict iPhone run was explicitly
stopped after reviews required source corrections; it is not counted as clean. The
first corrected native attempt failed because a split fixture drive reopened its older
Sync bookmark. The fixture now commits comparison/parent bookmarks before reopening; a second native
  attempt exposed imported-ID renumbering, corrected and covered above. The new run
  must verify both fixes. Neither superseded attempt is counted as successful native acceptance.

## Transfers and packaging

- **Opus F5 / Fable A3:** an upload part is removed after its HTTP consumer finishes,
  including failed PUTs; it can always be rebuilt from the original recording. Successful
  assembly removes download staging, including the already-assembled fast path. Incomplete
  downloads remain resumable. Swift checks now recreate repair pieces explicitly and
  assert completed staging is absent. This is separate from N9's recording/cache policy.
- **Astra A4 / Fable A2:** the ordinary Dockerfile packages the complete shared TypeScript
  and JSON module closure, rather than the old fixed pre-sync list.
- **Astra A5:** the Coolify archive includes `service/console.html`. Complete Bun minification
  keeps the expanded bundle below the helper's 120,000-byte encoded argument guard.
  Both actual Linux images build. A no-network container smoke checks the pairing page,
  CSP, owner provider API and authenticated sync route, in addition to health.
- `.dockerignore` excludes development artifacts, dependencies, runtime secrets and SDK
  sources from build context. Its separate hash is recorded with release evidence because
  the existing source-manifest file catalog does not include this filename.

## Verification record

The corrected full data suite is **275 pass, 0 fail, 2,605 assertions** and types are
clean. Ten focused correction/recovery tests pass with 65 assertions. Contract types
and actual standalone Swift transfer checks pass. The original enhanced sync workflow
passed on both hosts, with zero provider calls, before review corrections.

Current source is `.tools/n8-corrected-source.json` (219 files). The initial corrected
native builds used `n8-corrected-native-source.json`; subsequent packaging/fixture-only
changes do not change the app contract, data module or Swift they compiled. The current
coordinator `.tools/n8-reviewed-acceptance.ts` records each exit separately and cancels
its own children on failure. It runs enhanced native sync/cold links and a 650-clip,
501-state synthetic long-form archive on both hosts, followed by full Mac/strict iPhone
and the four Send/recovery variants. **These runs remain pending until complete logs
are read.** They cannot certify physical iPhones, Bluetooth or live model quality.

N8 remains unaccepted/unpublished until those gates, screenshot/accessibility inspection,
package smoke, service deployment and AppDrop build 11 are complete. README/VALIDATION
will then be updated to the delivered scope. N9 remains authorized as recorded in
`docs/N9-PRODUCTION-PLAN.md`; its absence is not counted as an N8 defect.
