# N8 final candidate — cumulative re-review (Fable)

Reviewer: Claude Fable 5.1, independent review sub-agent. Scope: the whole Audio Studio
project at the N8 final candidate, all layers (native iOS navigation and Mac workspace,
data/history/review/takes, service/providers/budgets/security/MCP ownership,
sync/offline/conflicts/transfers/recovery, tests/evidence/packaging/documentation), with
particular attention to the post-initial-review mechanisms: canonical streaming hashes,
asynchronous validation/decoding, the one-entry verified branch cache, integrated-parent
common-ancestor semantics and independent publication authorization. No other current
final report was read. `final-gate.md`, `resolution.md` and my own initial `fable.md`
were used to avoid reopening resolved findings.

## Method and provenance

- Frozen manifest verified at start (06:00 CST) and end (06:20 CST):
  `.tools/n8-final-source.json` and `docs/implementation-reviews/n8/final-source.json`
  both `5ab98732b8297fb7904dca2dd844191158c0c97b3a4ccba127951cf9b5cb136c`, 221 files.
  `.dockerignore` hash `2654d594…e554d` matches the gate's supplementary record.
- Only this file was written. No source/test/index/vendor edits, commits, native builds,
  UI drives, deployments, provider calls, credential reads or child delegation. Mac
  PID 11595 was left running (etime 1-08:02 at cutoff). `EXACT_FEEDBACK=0`; pinned Bun
  `.tools/bun/bun-darwin-aarch64/bun` used for three temporary probes, all written under
  `/tmp/fable-n8-probe` outside the repository and deleted afterwards.
- Read in full from the frozen source: `studio/sync-hash.ts`, `stable-json.ts`,
  `sync-client.ts`, `sync-format.ts`, `sync-origins.ts`, `sync-history.ts`,
  `sync-merge.ts`, `sync-apply.ts`, `sync-backup.ts`, `sync-review.ts`,
  `sync-workbench.ts`, `document-codec.ts`, the sync/adoption/restore/cold-open regions
  of `app.ts` (lines 405-462 whole), the Sync and Compare screens of `app.contract`
  (3394-3506) and their tasks (1084-1137), `service/sync.ts`, `service/sync-api.ts`, the
  MCP scope block of `service/server.ts`, `modules/apple/SyncAudio.swift`, the N8 diffs of
  `StudioAudio.swift`, `review.ts`, `workspace.ts`, `navigation.ts`, `production.ts`,
  `service/production.ts`, `tools/audio_metadata.py`, `Dockerfile`, `.dockerignore`,
  `tools/coolify_bundle.py`, `tools/native_sync_scale.ts`, `.tools/n8-final-acceptance.ts`,
  `service/sync-hash.test.ts`, the relevant `sync-corrections`, `sync`, `sync-merge`,
  `sync-history` and `sync-apply` test bodies, and the Exact runtime's turn-budget test
  (`vendor/exact/js/tests/it/turn_budget.rs`) to confirm `scheduler.yield()` semantics.
- All four `navigation-n8-{sync,cast}-{macos,ios}.png` captures (06:03-06:12) inspected.
- Evidence cutoff taken once at **06:18 CST**; nothing was polled afterwards.

## Verdict

**Not acceptable to close at this cutoff; one blocking gate failure and one confirmed
code defect to fix before the gates are rerun.** Design and ownership are sound and the
initial-review corrections are genuinely fixed in source (verified below). The new
bounded-hash, asynchronous validation and byte-hash-checked cache mechanisms are correct
on identity, integrity and immutability. But:

1. The final acceptance coordinator recorded **`n8-final-scale-ios` exit 1** at 06:15 and,
   by design, cancelled its remaining children. The full Mac suite, strict iPhone
   verification and all four Send/recovery variants therefore never started on the
   final manifest (no `n8-final-all-mac`, `verify-ios`, `send-*` or `recovery-*` logs
   exist). Same-source acceptance is incomplete, not merely pending.
2. The one-entry branch cache evicts on every alternation between the compared branch
   and its merge base, so each comparison status refresh revalidates both archives in
   full. Measured and reproduced (A1). This is the most likely contributor to the
   iPhone long-form adoption not settling within the driver's bound.

Fix A1, correct the scale driver's conflated error (A2), rerun the coordinator, and read
the complete logs; nothing else in this review blocks that rerun.

---

## A. Confirmed defects (reproduced from the frozen source)

### A1. Single-entry branch cache thrashes between comparison version and merge base — High (reproduced)

- **Where:** `studio/sync-client.ts:33` (`branchCache` is a Map but `rememberBranch` at
  `:41` clears it before every insert), `:46` (`readCloudBranch` clears on any miss);
  `studio/sync-workbench.ts:19-20` (`compareSync` reads `comparison.version` then
  `comparison.base` every call); `studio/app.contract:1084` (`syncStatus` resource is live
  on the Sync and Compare routes), `:1095-1098` (`watchSync` refreshes it every 1000 ms
  while an action is pending), `:1198-1199,1430` (every save, direction and comment
  mutation refreshes it); `studio/app.ts:453-455` (the `compare` action itself calls
  `fetchSyncBranch(version)`, then `findSyncAncestor` which caches the ancestor and evicts
  the version, then `allowSyncAudition` which re-reads and revalidates the version).
- **Reproduction (probe, in-memory storage, no network):** cache A and B, then read
  A, B, A, B: every read after the first alternation returned a new object
  (`a1!==a2`, `b1!==b2`), i.e. a full `checkedBranch` (bytes hash, `JSON.parse`, zod,
  `cloudVersionHash`, async unpack, freeze). On the same 650-clip / 501-state synthetic
  archive the scale driver uses (`workbenchHistory(60,500,'mixed')`, 1,723,557 bytes per
  branch), a hit costs ~8 ms and each miss ~280-350 ms in Bun without scheduler yields;
  with `scheduler.yield()` in the Exact runtime the wall time per miss is higher, not lower.
- **Impact:** with a merge base present (the normal case after the first publication),
  every `syncStatus` refresh costs two cold validations; the adoption path costs at least
  four (compare action twice, `compareSync` inside `adopt-*` twice), plus
  `importBranchHistoryAsync`, `writeSyncBackup` (re-hashes the whole archive), the
  compact save and the intent validation (`sync-apply.ts:9` unpacks again). The Mac
  long-form drive went from 157.9 s to 166.8 s on the final source; the iPhone drive did
  not settle in 20 s after `sync-adopt-cloud` (see A2). "Only one branch is memoized" is
  implemented literally; the comparison needs two.
- **Fix:** keep the body-hash integrity check and freeze, but make the cache a small LRU
  (3 entries is enough: version, base and the head), or pin exactly the comparison's
  `version` and `base` while a comparison file exists. Add a data test that
  `readCloudBranch(version)`, `readCloudBranch(base)`, `readCloudBranch(version)` returns
  the same object for the third call. Separately, do not revalidate inside the `compare`
  action after `findSyncAncestor`; pass the already-checked `branch` to
  `allowSyncAudition`.

### A2. iPhone long-form acceptance failed and the driver's error conflates two outcomes — Blocking evidence (read once at cutoff)

- **Where:** `.tools/n8-final-acceptance-results.json` (`n8-final-scale-ios` exit 1,
  06:15); `.tools/n8-scale-ios-9f12d788.acceptance.log`: after `tap sync-adopt-cloud`,
  both `clock data` and `clock settle` reported `settled:false … requests still in flight
  at its bound (20 s)`, then `state workspace.stateCount` read **501** (unchanged) and the
  final hatches read `inFlight:0, refused:0, limited:0, dropped:0`. The script then read
  `project.json` and threw `Scale adoption duplicated history or changed the edit`
  (`tools/native_sync_scale.ts:14`).
- **What it shows:** on the iPhone simulator the adoption of the 650-clip / 501-state
  archive had not completed within the driver's 20 s settle bound; the saved document
  was either still pre-adoption or the adoption failed after the state reads. The error
  message asserts duplication, which the log does not show. The Mac run of the same
  driver passed (503 states, 166.8 s whole workflow). The earlier `n8-memory-scale-macos`
  success (157.9 s) predates the ancestry-only change and is Mac-only.
- **Consequence:** per the coordinator (`.tools/n8-final-acceptance.ts:6,` `stop()` on
  error) the full Mac suite, strict iPhone verification and the four Send/recovery
  variants were cancelled before starting. None of the gate's "in-flight final
  acceptance" items beyond builds, both enhanced sync fixtures and the Mac long-form
  completed on the final manifest.
- **Fix/check:** in `native_sync_scale.ts`, wait on `state pending(syncChanged)` (or poll
  `syncStatus.progress`) with a bound proportional to the archive before reading the
  document, and split the assertion into "adoption did not finish", "history
  duplicated" and "edit changed" with the observed values. Rerun after A1.

### A3. Review-note conflicts render raw JSON including heard-audio references — Medium (reproduced)

- **Where:** `studio/sync-review.ts:14` (`pick` stores `stableJSON(l)` / `stableJSON(r)`
  for non-string sides) and `:18-19` (the compared value is the whole note minus `id`,
  including `anchor`); `studio/sync-workbench.ts:23` passes `c.local` / `c.remote` for
  review conflicts straight through (only timeline conflicts go through `describe()`);
  `studio/app.contract:3444-3445` prints them on the card.
- **Reproduction (probe):** base/local/remote notes with the same entity and different
  comments produce one conflict whose `local` is a 386-character JSON string beginning
  `{"anchor":{"references":[{"assetId":"a","clipId":"1",…,"text":"Welcome back to the
  show, …` for a single reference; `references` allows up to 2,000 entries with
  100,000-character `text` each (`sync-format.ts:10-11`).
- **Impact:** the conflict card the initial review praised for passages (percent/dB,
  start/duration; confirmed in the Mac capture) regresses to a JSON wall the moment two
  devices edit the same comment. The native fixtures never create a review conflict, so
  no capture shows it.
- **Fix:** compare review notes on `{kind, comment, at, end, deleted}` for the visible
  string and render as `Fix · 0:05.44 · "comment"`; keep the full content equality for
  the conflict decision. Add a `review:` conflict to `sync.test.contract` or the data
  test so the rendered string is asserted.

### A4. Native assembly installs a recording the ledger then refuses — Low (source-read, not driven)

- **Where:** `studio/modules/apple/SyncAudio.swift:101-103` only refuses when the
  destination file exists *and* the ledger digest differs; `:119-125` moves the assembled
  file into place and only then calls `remember(src,digest)`, which throws at `:30` if
  the ledger holds a different digest for that path.
- **Scenario:** a device whose original at `app:/data/recordings/<id>.wav` was deleted
  locally (ledger still holds the old digest) downloads a branch that names the same
  path with different content. Assembly succeeds, the file is installed, `remember`
  throws, the op fails, and every later `syncHash` on that path (prepare/share) throws
  "An original recording changed on this device" with no UI path to clear it.
- **Fix:** evaluate `previous == nil || previous == digest` before assembling (move the
  `:103` guard above the staging write without the `fileExists` conjunct), or roll the
  install back when `remember` fails. A standalone Swift check in
  `tools/sync-audio-test/main.swift` can cover "ledger mismatch with missing file".

## B. Verified corrections from the initial reviews (no longer open)

- **Fable A1 (restore-point duplication):** `sync-backup.ts:11` canonicalizes under the
  local device before saving; `app.ts:432` imports with the device label;
  `sync-corrections.test.ts:26` asserts a single restore edit. Fixed.
- **Fable A2 (Dockerfile):** `Dockerfile:7` copies `studio/*.ts studio/*.json`; every
  non-test service import of `../studio/...` is top-level (37 modules, no
  subdirectories); the final normal and Coolify images built and the no-network smoke
  passed health, console, pairing control, CSP, owner providers and authenticated sync
  (400 for a missing episode) on both images. Fixed.
- **Fable A3 / Opus F5 (transfer staging):** `sync-client.ts:60` removes each upload part
  in `finally`; `SyncAudio.swift:99,112,126` remove download staging on the fast path,
  on a bad part and after assembly. Fixed; the `sync-backups` folder is the only
  remaining growth point (B4).
- **Astra A1 / Opus F1 (publication authorization):** `publicationBase` is recorded at
  compare time (`app.ts:455`), adoption sets `base` to it and `mergeAncestry` keeps the
  remaining parents (`app.ts:413,440`); `refreshSync` only ever sets a base from `null`
  (`sync-client.ts:48`); `prepareSync` carries `state.mergeParents` as `parents` and a
  published result clears them, a retained one replaces them with the retained version
  (`:55,64`). Server CAS is `head===base` only (`service/sync.ts:35`), independent of the
  merge base. Correct.
- **Integrated-parent ancestry:** `compare` sends `[base, ...mergeParents]` to
  `/ancestor` (`app.ts:453`), the server takes up to 65 roots and computes the unique
  lowest common ancestor (`service/sync.ts:51-53`), offline uses the cached graph with
  the same algorithm (`sync-client.ts:77`). `sync-corrections.test.ts:54` proves a
  locally removed adopted passage stays removed on re-comparison, and I traced the merge:
  base = adopted branch, local absent, remote unchanged versus base → removal wins
  (`sync-merge.ts:11,31`).
- **Streaming hash identity:** `stableJSONChunks` reproduces JSON's integer-key ordering
  through a null-prototype object (`stable-json.ts:13`), skips undefined/function/symbol
  members and nulls them in arrays, handles `toJSON`, detects cycles, and never splits a
  surrogate pair (`:20`); `cloudVersionHash` escapes chunk-by-chunk, which is exact
  because JSON string escaping is per code unit once pairs are intact. Matches the
  server's `digest(JSON.stringify([episode,device,base,parents,stableJSON(snapshot),label]))`
  (`service/sync.ts:26`); `sync-hash.test.ts:3` covers escaped Unicode, numeric keys, a
  lone surrogate and a 20,000-emoji string.
- **Asynchronous validation:** `validateCloudSnapshotAsync` runs the same generator as
  the synchronous service path (`sync-format.ts:30-43`); zod produces a fresh review copy
  while `document` is passed by reference into a lazy, freezing decoder
  (`document-codec.ts:105-132`) that never writes to its packed input. `freezeArchive`
  then freezes the metadata deeply; `historyContent` memoizes only frozen projects
  (`sync-origins.ts:8`). I grepped for in-place mutation of markers/origins/states in
  `studio/*.ts`: none on cached objects.
- **Cache integrity:** `readCloudBranch` hashes the file bytes before trusting the memo
  and `sync-hash.test.ts:5` proves altered bytes are rejected with "immutable identity".
  Memoization holds the parsed branch plus a WeakMap decode, not the serialized string.
- **Turn budget:** the Exact runtime provides `scheduler.yield()` and refuses a turn over
  100 ms of module time (`turn_budget.rs:73-83`); `yieldArchive` is a no-op in Bun, so the
  data suite does not exercise yielding, only equivalence.
- **Scope/ownership:** unchanged from the initial review and re-read: `/v1/sync/*` is the
  only non-MCP path agents reach (`server.ts:294-297`); read gates audio, generate gates
  uploads, everything else is owner-only (`sync-api.ts:66-76`); `propose_sync_edits`
  retains with `mayPublish=false` and `prepare` seeds a head only for an owner on an
  empty episode (`sync-api.ts:42,60`); `tools/list` filters by scope (`server.ts:170`).

## C. Inferred risks (not reproduced in a driven app)

- **C1. Ambiguous base after adopting two retained branches.** `service/sync.ts:51-53`
  and `sync.test.ts:11` return `null` for `commonAncestor([a,b], merge(a,b))`. A device
  that adopted agent branches A and B separately and then compares a cloud merge of both
  gets "No unambiguous shared base" and only whole-version adoption. Safe, but a
  foreseeable agent workflow dead-ends; N9 can synthesize a recursive base.
- **C2. Remaining synchronous stretches against the 100 ms budget at the 8 MiB bound.**
  `cacheCloudBranch` stringifies the whole branch (`sync-client.ts:43`), `readCloudBranch`
  parses it (`:46`), `reply()` parses the HTTP body (`:29`), `cloudSnapshot.parse` runs
  zod over up to 10,000 markers (`sync-format.ts:43`), `importBranchHistory` is
  synchronous after warm-up (`sync-history.ts:16-31`) and compares receipts by repeated
  `stableJSON` in a nested search (`:28`, quadratic in receipts). The 1.7 MiB archive
  passed on Mac; nothing proves the native 8 MiB response bound, as the gate states.
- **C3. Argument-spread limit in `freezeArchive`** (`stable-json.ts:24`): JavaScriptCore
  throws past roughly 300,000-1,000,000 spread values (probe: 300k ok, 1M fails). Not
  reachable under the 8 MiB bound; replace with an index loop for hygiene.
- **C4. Unbounded local growth per adoption.** Each adoption writes a full restore point
  (`sync-backup.ts:11`, ~1.7 MiB at the scale archive) and appends to `state.backups`
  with no cap; `sync-backups/*.wav` hardlinked/copy backups (`SyncAudio.swift:121`) are
  never pruned; `cloud_versions` bodies are retained forever server-side. N9 retention.
- **C5. Agent storage quota** (initial B1) is still open: `begin_sync_audio_upload` and
  `propose_sync_edits` have no per-connection byte allowance.
- **C6. Decoded review shared by reference.** `branchDecoded` values are not frozen
  (`sync-client.ts:39`) and adoption spreads the cached review into the local one
  (`app.ts:435-436`). No mutation exists today; freezing `decoded` would make the
  "immutable cache" claim complete.
- **C7. Silent fallback in `compare`** (`app.ts:453`): any fetch error, including an
  identity mismatch from the service, falls back to the cached branch without surfacing
  why. Acceptable offline behavior; log or show the reason.

## D. UX feedback (captures and contract)

- The Mac and iPhone Compare captures show the intended audition model: A/B/C buttons,
  "Listening to B · Cloud · whole version", three aligned lanes including the imported
  alternate voice, "1 of 1 decisions made", and a passage card "Eli · 0:05.44 · Volume"
  with "60% · -4.4 dB" versus "80% · -1.9 dB" and a checked choice. The cast captures
  show the two-decision reconciliation with readable provider/voice/speed rows. Single
  transport with "Return to episode · paused" is consistent with N4-N7.
- Still open from the initial review: no cloud status chip on the episode row (the user
  must open Sync to learn "Newer local changes remain to share"); the saved-branch list
  (`app.contract:3486-3490`) shows no created time and no "cached for offline" mark.
- Review conflicts need A3 before they are presentable.
- The "Share this edit" button runs prepare, publish and refresh in one tap
  (`app.ts:449`); progress text and MB counter are good, but a failed PUT mid-way shows
  "Local snapshot kept · retry or check publication" with both "Resume" and
  "Check publication before replacing it" visible, which is correct but could say which
  part failed.

## E. Evidence status at cutoff (06:18 CST)

| Evidence | State at cutoff | Counted |
|---|---|---|
| `.tools/n8-final-data.log` | 280 pass / 0 fail / 2,622 assertions, 76 files, on the final manifest | yes |
| `.tools/n8-final-types.log` | clean | yes |
| Final normal + Coolify images and `n8-final-container-smoke.log` | both built; health/console/pairing/CSP/providers/sync smoke green, zero provider calls | yes |
| `n8-final-build-{mac,ios}` | exit 0, signed Mac app and simulator app on this manifest | yes |
| `n8-final-repro-mac.log` | separate-workspace build, 75 matching studio files, same source hash | yes |
| `n8-final-sync-{macos,ios}.log` | complete JSON, all nine scenario flags true on both hosts, 5 states, provider calls 0 | yes |
| `n8-final-scale-macos.log` | 650 clips, 501→503 states, 1,686,605 bytes, 166.8 s whole workflow | yes (functionality only) |
| `n8-final-scale-ios` | **exit 1**, adoption not settled within 20 s; see A2 | failed |
| Full Mac suite, strict iPhone verify, four Send/recovery variants | never started (coordinator cancelled) | no |
| `n8-memory-scale-macos.log` | 157.9 s on pre-ancestry source | historical |
| Captures `navigation-n8-*` | from the final fixtures, inspected | yes |

## F. N9 scope and out of scope

Pronunciation research, music discovery and beds, quality verification, voice cloning,
retention policy and long-form performance remain authorized later work;
`.tools/n9-preparation` holds only `AudioQuality.swift`, a quality-signal runner and a
transcript comparison prototype, none wired into the app. C1-C5 above are N9 unless A1's
rerun shows the iPhone bound still cannot be met, in which case the receipt comparison
and intent revalidation costs move into N8. Physical devices, Bluetooth and live provider
quality remain unverified, as the gate states.
