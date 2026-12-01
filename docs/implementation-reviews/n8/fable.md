# N8 cumulative review — Fable

Reviewer: Claude Fable 5.1, independent review sub-agent. Scope: the whole Audio Studio
project at the N8 candidate (N7 build 10 staged baseline plus every unstaged/new first-party
file), across native UX and navigation, data/history/native audio, service/providers/MCP,
security and ownership, sync/offline/conflict/transfer/recovery, tests and evidence,
packaging and documentation. No other current N8 report was read. N7 `resolution.md`,
`release-gate.md` and my own N7 report were used only to avoid reopening fixed findings.

## Method and provenance

- Frozen manifest verified at start (04:53 CST) and end (04:57 CST) with
  `tools/source_fingerprint.py --manifest .tools/n8-candidate-source.json`:
  `96470d2ad2b26fbd137c0e51519d6b00d568966c2e066fd25a4f4aaabc87f3f1`, 217 files;
  `docs/implementation-reviews/n8/review-source.json` is byte-identical. No commits,
  index changes, source/test/vendor edits, native drives, builds, deployments, provider
  calls or credential reads were made. Only this file was written. Mac PID 11595 untouched;
  `EXACT_FEEDBACK=0`; pinned Bun `.tools/bun/bun-darwin-aarch64/bun` used for probes.
- Read in full from source: `service/sync.ts`, `sync-api.ts`, `sync-audio.ts`,
  `agent-tokens.ts`, the N8 `server.ts` diff and the MCP access/scope block,
  `studio/sync-format.ts`, `stable-json.ts`, `sync-client.ts`, `sync-origins.ts`,
  `sync-review.ts`, `sync-history.ts`, `sync-merge.ts`, `sync-apply.ts`, `sync-backup.ts`,
  `sync-workbench.ts`, `cast-sync.ts`, `document-codec.ts`, the `model.ts` core, the N8
  diffs of `app.ts` (all sync/cast/activate/openProduction/repair regions read whole),
  `production.ts`, `review.ts`, `workspace.ts`, `navigation.ts`, `document-codec.ts`,
  the Sync/Compare/Cast regions and sync actions of `app.contract`,
  `modules/apple/SyncAudio.swift`, `StudioAudio.swift`, `tools/audio_metadata.py`,
  `tools/sync-audio-test/main.swift`, `tools/native_sync_fixture.ts`,
  `.tools/n8-candidate-acceptance.ts`, every `service/sync*.test.ts`, `cast-sync.test.ts`,
  `studio/sync.test.contract`, `Dockerfile`, `tools/coolify_bundle.py`, `deploy/*`,
  `README.md`, `VALIDATION.md`, `docs/N8-SYNC-PLAN.md`, `docs/N8-IMPLEMENTATION-NOTES.md`.
- All four `navigation-n8-{sync,cast}-{macos,ios}.png` captures were inspected.
- Two temporary probes were run outside the repo and deleted afterwards: a Dockerfile
  file-set resolution check (`bun build` from a temp copy of exactly the files the
  Dockerfile copies) and a source-level restore-point probe through `answer()` against a
  temp service directory with an in-memory storage, no network, no provider transport.
- Evidence cutoff taken once at **04:57 CST**; nothing was polled afterwards.

## Verdict

**Not ready to close N8; ready to resolve.** The N8 design is sound and matches the sync
plan: immutable content-addressed versions with CAS heads and retained branches,
transactional request/retire fencing, bounded verified part transfers on both sides,
portable history origins, a roll-forward intent protocol, explicit three-way merge with
no timestamp resolution, and a native Sync route that reuses the single transport and the
N4-N7 audition owner. Scoped MCP cannot publish a head, use owner REST decisions or
spend credits. Zero provider calls across all fixtures is consistent with the code.

Three confirmed defects need fixing before closure, in order of importance:

1. Restoring a local restore point duplicates the entire pre-adoption history as
   "Cloud archive" states, defeating the N8 origin deduplication. (Medium, reproduced)
2. The root `Dockerfile` no longer packages a runnable service: five studio modules the
   N8 service imports are not copied. Only the Coolify bundle path works. (Medium,
   reproduced)
3. Native upload and download part files are never deleted, so every shared or fetched
   recording leaves a second full copy on the device permanently. (Medium)

Evidence at cutoff: the enhanced native sync fixture is green on **both** hosts on the
candidate manifest; the full Mac regression, strict iPhone verification and the four
Send/recovery variants were still pending and are **not** counted below.

---

## A. Confirmed or reproduced defects

### A1. Restore point adoption duplicates local history — Medium (reproduced)

- **Where:** `studio/app.ts:430` (`restore-local` calls
  `importBranchHistoryAsync(doc, backup.document, backup.review, review, backup.review, state.device)`);
  `studio/sync-history.ts:18` (`theirs=canonicalHistory(remote,theirs,'cloud')`);
  `studio/sync-origins.ts:10` (origin key includes the device label);
  `studio/sync-backup.ts:10` (`writeSyncBackup` stores the raw `review`, which carries no
  origins for states that have never been shared).
- **Reproduction (source-level probe):** seed published; local doc with three edits
  (4 states); `compare` + `adopt-cloud` of an agent branch → 7 states and 6 origins;
  `restore-local` of the restore point → **11 states**, labels
  `Cloud archive · Local 0.9`, `Cloud archive · Local 0.8`, `Cloud archive · Local 0.7`
  plus `Restore pre-adoption edit`. A second restore of the newer point added 2 more
  (13 states): the one state that still had no origin was duplicated again.
- **Why:** the backup's states are keyed as `['cloud', …, id, …]` on import while the
  live review already holds the same states under `[device, …, id, …]`, so no key
  matches and every uncovered state is re-imported. The existing
  `sync-native-source.test.ts` restore assertion checks gain and note count only, so the
  suite does not see it.
- **Fix:** canonicalize restore points under the local device before writing them
  (`writeSyncBackup(storage, document, canonicalHistory(document, review, device))`) and
  pass the same device label for `theirs` in the restore path (add a `remoteDevice`
  argument to `importBranchHistory`, or canonicalize `backup.review` with `state.device`
  before the import). Alternatively, since adoption already retains every pre-adoption
  state, restore could move the cursor to the saved revision and replace only the review.
  Add an assertion that `states.length` grows by exactly one on restore.

### A2. Root `Dockerfile` does not include the N8 service's studio imports — Medium (reproduced)

- **Where:** `Dockerfile:7` copies `script.ts model.ts document-codec.ts proposals.ts
  audition.ts episode-project.ts fixture.json`. Runtime imports in non-test service files
  now also need `studio/review.ts` (`emptyReview` in `sync-api.ts:14`),
  `studio/sync-history.ts` (`sync-api.ts:15`), `studio/sync-format.ts`,
  `studio/stable-json.ts` and transitively `studio/sync-origins.ts`.
- **Reproduction:** `bun build service/server.ts --target bun --packages external` from a
  temp directory containing exactly the Dockerfile's copied files fails with
  `Could not resolve: "../studio/review"` and `"../studio/sync-history"`.
- **Impact:** the plain image path documented in N7 ("the actual resulting image builds,
  starts with network disabled") is broken for N8. `tools/coolify_bundle.py` bundles with
  `bun build`, so the Coolify inline path still works; the two paths have silently
  diverged. Anyone building the root image for a container smoke, a registry or a
  fresh machine gets a service that cannot start.
- **Fix:** copy the whole `studio/*.ts` set the service needs (or `COPY studio ./studio`
  with a `.dockerignore` for `target`, `.gen`, `.exact`, assets), and add a data-level
  test or a fingerprint-time check that every `../studio/*` import reachable from
  `service/server.ts` is in the Dockerfile copy list.

### A3. Native transfer part files are never cleaned up — Medium

- **Where:** `studio/modules/apple/SyncAudio.swift:85-87` writes
  `sync-transfers/upload/<hash>-<index>.part` per uploaded part;
  `studio/sync-client.ts:42` PUTs it and never removes it. Download parts under
  `sync-transfers/download/<hash>/<index>.part` are read by `syncAssemble`
  (`SyncAudio.swift:109-116`) and kept after a successful assembly. `grep -rn
  sync-transfers studio` finds no removal in TypeScript or Swift; `AudioEngine.swift`
  only removes its own temporaries.
- **Impact:** sharing an 800 MiB recording leaves 800 MiB of dead parts; every retry
  rewrites them; every downloaded branch recording keeps a second copy beside the
  assembled WAV. On a phone this is the first thing that fills storage once real
  episodes are synced, and nothing in the UI shows or clears it.
- **Fix:** delete the upload part after its PUT succeeds (or have `syncUploadPart`
  return a temp path the native side unlinks on the next call), delete the download
  folder after `syncAssemble` succeeds, and sweep `sync-transfers` for stale folders on
  launch. Keep parts only while a transfer is incomplete.

## B. Inferred risks (not reproduced)

- **B1. Unbounded storage from scoped agents.** `begin_sync_audio_upload` (`generate`)
  registers arbitrary manifests and part directories; `propose_sync_edits` (`propose`)
  stores up to 16 MiB per version with no per-connection quota (`sync-api.ts:59-60`,
  `sync-audio.ts:15`). Owner budgets cover provider dollars, not service disk. Consider a
  per-connection byte/version allowance surfaced in the connections list.
- **B2. `publishSync` lock leak on a corrupt state file.** `sync-client.ts:40` acquires
  the flock and then calls `readSync` before the `try`; if parsing throws, `unlock` never
  runs for that process lifetime. Move `readSync` inside the `try`.
- **B3. Base discovery depends on the server having generated the episode.** `prepare`
  returns `seed:null` unless `status==='ready_for_review'` (`sync-api.ts:37`), and
  `refreshSync` only adopts a base when the local fingerprint equals the head or a local
  state matches the seed (`sync-client.ts:30`). A device that edited before ever matching
  a head on a draft-only (local-copy) episode never gets a base: every publication is a
  conflict and the compare screen shows "No unambiguous shared base" with no merge. This
  is correct and safe, but a one-tap "treat the published version as my base" would avoid
  dead ends.
- **B4. Per-second validation of the cached branch while sharing.** `watchSync` refreshes
  `syncStatus` every 1000 ms during a pending `syncChanged`; `syncView` →
  `compareSync` fully unpacks and validates the cached branch each time. Fine for the
  fixtures; long-form N9 performance work should memoize by branch version.
- **B5. Full SHA-256 rescans.** `prepareSync`, `publishSync` and `downloadBranchAudio`
  hash every referenced recording on every call (`syncHash`). The ledger in
  `SyncAudio.swift:21` could short-circuit on unchanged size/mtime. N9 scope.
- **B6. `maxRequestBodySize` is 20 MiB** while the archive bound is 16 MiB of stable JSON;
  a client sending non-stable, whitespace-rich JSON near the bound gets a transport
  413 rather than the "exceeds 16 MB" message. Cosmetic.

## C. Design and UX feedback

- **C1. Conflict rows show raw JSON.** `syncView` passes `describe(c.local)`
  (`sync-workbench.ts:26`) straight to the native list; the Mac capture shows
  `This device: {"gain":0.6} / Cloud: {"gain":0.8}` and a timing conflict would show up to
  600 characters of JSON. N7 resolved the same issue for proposals (volume as percent plus
  dB change). Render volume as percent/dB, timing as start/length deltas, and presence as
  "Removed on this device". The iPhone layout, labels (A/B/C), single transport and
  "Return to episode · paused" are otherwise clear and match the N4-N7 audition model.
- **C2. The Sync route is reachable only from the episode menu** (`open-sync`,
  `app.contract:2556`). There is no indicator on the score or shows list that a newer cloud
  head exists or that a snapshot is unshared; the user has to open the route to learn
  "Newer local changes remain to share". A small status chip on the episode row would make
  offline/online state visible without navigation.
- **C3. "Keep both" has no `testId`** (`app.contract:3447`), so the explicit both-sides
  path is not reachable from the native fixtures; today only the service tests cover it.
- **C4. `README.md` still describes cloud sync as "the next milestone, N8"** and lists MCP
  tools without the seven sync tools. Expected pre-release, but the gate lists
  documentation in scope; update when N8 ships.

## D. Evidence status at cutoff (04:57 CST)

| Evidence | State at cutoff | Counted |
|---|---|---|
| Data suite `.tools/n8-candidate-data.log` | 266 pass / 0 fail / 2,546 assertions on this manifest | yes |
| `n8-candidate-types.log` | clean | yes |
| Enhanced native sync fixture, Mac `n8-candidate-native-mac.log` | complete JSON: manualOfflineEdit, explicitConflictChoice, lostReplyRecovered, historyOnlyRepair, localCloudFork, castConflictResolved all true; providerCalls 0; 5 states | yes |
| Enhanced native sync fixture, iPhone `n8-candidate-native-ios.log` | complete JSON with the same flags; coordinator records exit 0 | yes |
| Earlier fixtures `n8-ready-native-{mac,ios}.log` | green but predate the deletion/repair correction and lack the two enhanced flags | historical only |
| Full Mac regression `n8-candidate-all-mac.log` | partial (first file groups green at cutoff) | no |
| Strict iPhone `n8-candidate-verify-ios.log` | running (estimated ~20 min) | no |
| Four Send/lost-reply variants | not started | no |
| Separate-workspace Mac build `n8-candidate-repro-mac.log` | built and signed on this manifest | yes |
| Pure Swift transfer tests | pass per gate; harness reviewed, not rerun | gate claim |
| Captures `navigation-n8-*` | present and inspected; sync captures are from the enhanced fixture (A/B lanes, listening label, one transport); cast captures show the two-decision reconciliation | yes |

The N7 deletion-stack failure has a corrected `afterSaved` (`app.contract:2413-2418`) and
a contract test (`sync.test.contract`, second test) that passed in `n8-ready-all-mac.log`;
the candidate rerun was still in progress.

## E. Layer notes (reviewed, no defect found)

- **Service versions (`sync.ts`).** Pre-check and in-transaction re-check of the request
  key, retire fencing in the same immediate transaction as lookup, parent-episode check,
  identity collision check, CAS on `head===base`, LCA that returns null for criss-cross.
  Replay payload includes `mayPublish`, so a retry that flips retain/publish is rejected
  rather than silently reinterpreted. Tests cover third arrival, stale choice, retirement
  and reordered JSON replay.
- **Audio store (`sync-audio.ts`).** Generation-fenced parts, `wx` temp writes, rename
  inside the transaction, strict size/digest per part, whole-file digest plus Python
  metadata verification before `ready=1`, owner-only replacement of unverified claims,
  repair that never generates. `registerFile` hardlinks the job WAV into staging; this is
  safe because N7 publication renames normalized results into place rather than writing
  in place, and the blob survives original removal (tested).
- **HTTP/MCP ownership.** `/v1/sync/*` is the only non-MCP path agents may reach;
  read scope gates audio, generate scope gates uploads, repair/sessions/drafts/publish/
  retain/choose/resolve/ancestor are owner-only; `server-sync:` keys are reserved;
  `tools/list` filters by scope and every tool has an explicit access entry; proposals via
  `propose_sync_edits` use the agent's connection id as device. Range handling, part
  bounds and path validation are correct.
- **Snapshot format.** Episode-source check, media manifest completeness and duration
  consistency, exact heard-note reference checks against the mapped revision, unique
  entity ids. `cloudAudioPath` allows bundled `assets/*.wav` and native recording paths
  only.
- **Client state and transfers.** Device id under its own lock; per-service/episode state;
  pending snapshot persisted with `attempted` before the publish POST; exact retry;
  `check` retires or finds the lost publication server-side before clearing the outbox;
  downloads verify metadata before planning and assemble through the Swift digest check;
  path/content collisions and bundled-asset divergence refuse rather than overwrite.
- **Merge and review.** `mergeTimeline` groups volume / speaker / performance-and-timing,
  treats delete-vs-edit and colliding new clips explicitly, rejects stale choices, and
  re-validates bounds. `mergeReview` keys on entity ids, supports Keep both only where
  meaningful, refuses stale choices, never resolves by timestamp.
- **Adoption and recovery.** Both adoption kinds and restore run under the sync lock and
  project lock, re-verify the comparison fingerprint and branch, refuse with a pending
  publication or an attempted Send, park playback, write a backup, then commit a
  roll-forward intent; `recoverSyncApply` runs before every document read and writer.
  `openPublishedEpisode` prefers a registered local document and refuses a late download
  over newer local work.
- **Cast reconciliation.** Voice/model controls merge as one group; stale fingerprints and
  stale choices are rejected; the old show is retained as a labeled copy and prepared
  drafts are invalidated.
- **Native audio.** `SyncAudio.swift` does file-sized work on a serial utility queue,
  64 KiB reads, CryptoKit digests, PCM16 mono/stereo 8-192 kHz checks, atomic replacement
  with a hardlinked backup. `audio_metadata.py` now handles stereo and rejects partial
  frames.

## F. Deferred and out of scope

N9 pronunciation research, music discovery/beds, expanded verification, voice cloning,
retention policy, long-form payload/performance and the agent-to-listener scenario are
not treated as N8 defects. Physical device, Bluetooth, live provider quality and the public
service (still N7) remain unverified as the gate states. B4 and B5 above belong to the
N9 long-form performance work unless they block the native 8 MiB bound earlier.
