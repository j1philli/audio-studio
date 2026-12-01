# N8 cumulative review — Opus

Reviewer: Opus 5.5 (independent; no other N8 report read, no delegation).
Candidate: `.tools/n8-candidate-source.json`, 217 files, manifest SHA-256
`96470d2ad2b26fbd137c0e51519d6b00d568966c2e066fd25a4f4aaabc87f3f1`. I verified it with
`tools/source_fingerprint.py --manifest` before and after the review, and it matched both times.
Native logs were read once, at 04:53 CST on 2026-11-18. I wrote nothing in the repo except this
file. Probes ran from `/tmp/n8opus-probe/`. I did not touch the index, run native builds or UI
drives, or make provider calls. PID 11595 was left alone. Bun was pinned, with `EXACT_FEEDBACK=0`.

## Verdict

**Not ready to accept as N8. One high-severity sync correctness defect must be fixed first.**
The design and most of the implementation are solid:
- immutable versions with CAS (compare-and-swap) heads
- lost publications are fenced
- bounded, verified audio transfers that stay out of the JS heap
- three-way merge that keeps both histories
- roll-forward adoption
- scoped MCP that cannot publish

My data suite rerun (266/0/2,546) and `tsc` are clean. However, adopting a branch can silently
throw away a newer cloud head that was never compared (F1, reproduced). That breaks N8's core
promise that newer work is kept as a conflict. The other findings are medium or low.

## Confirmed defects

### F1 (high): adopting a branch overwrites an uncompared newer head
`studio/app.ts:438` (the `adopt-cloud` / `adopt-merge` branch of `syncAction`) sets
`base: state.head` no matter which branch `version` was compared. It also sets
`mergeParents: [version, state.base]` minus the head. The next Share publishes with `base = head`,
so the server CAS check at `service/sync.ts:35` (`head(...) === v.base`) passes.

Two ways this happens:
- The user compares a retained branch that is not the head (an agent proposal from
  `propose_sync_edits`, or an older device branch). The UI lists every retained item for comparison.
- The user compares the head, a refresh then brings in a newer head, and the user adopts the
  older comparison.

**Reproduction:** `/tmp/n8opus-probe/adopt-base.test.ts`, which mirrors
`service/sync-native-source.test.ts`.
1. Seed the episode, then refresh, so base = seed.
2. Make a local gain edit on clip 1.
3. Another device publishes H1 on top of the seed (clip 3 gain 0.2), so head = H1.
4. An agent's branch P is retained (clip 2 gain 0.6).
5. Refresh, compare P, adopt-merge, then Share.

**Result:** Share returns ok, the head is a new version, and its gains are `[0.4,0.6,1,1]`.
H1's clip 3 = 0.2 is gone from the published head, and nobody ever heard H1. H1 survives only as
an unreferenced ancestor.

**Fix:**
- After adoption, set the local base to the branch whose content was actually integrated: `version`.
- Add `state.base` to `mergeParents` instead of using `state.head`. Then a later or uncompared
  head makes Share return a conflict ("Both branches kept").
- Or refuse adoption when `version !== state.head` and `state.head` has not been compared.

**Check:** turn the probe into a test, plus the variant where a refresh happens between compare
and adopt. Add a native fixture step where a third arrival lands *before* adoption. The current
fixture only adds the third arrival after publication.

### F2 (medium): adoption rewrites the whole `review.json` without `review.lock`
`commitSyncApply` (`studio/sync-apply.ts:10`) writes the full `review.json` snapshot (all
episodes). Its callers (`studio/app.ts:418`, `:426`, `:430`, `:440`) take that snapshot with
`reviewDocument()` while holding only `project.lock`.

Send acknowledgement, rejection and retirement do not hold `project.lock`. They write under
`review.lock` only, after the network call (`studio/app.ts:290`, `:294` → `acknowledgeReview`,
`:307`). Same-episode adoption is blocked by `review.pending?.attempted`, but a Send for episode Y
can still be in flight while the user switches to X and adopts:
- If the acknowledgement's read-modify-write straddles the adoption, X's adopted review reverts,
  while `project.json` keeps the adopted history.
- If it happens the other way round, Y's receipt is lost and Y goes back to "attempted".

The lock discipline is confirmed by reading the code. The interleaving is inferred; I did not
reproduce it natively.

**Fix:** take `review.lock` (ordered after `project.lock`, as `guardedReview` does) around the
snapshot and `commitSyncApply`, and in `recoverSyncApply`. Or write only the episode's own entry
under `review.lock` during `finish`.

**Check:** a source test with a storage whose `flock` really serialises, delaying one ack between
adoption's read and its write.

### F3 (low/medium): the episode-length merge conflict is spurious and the choice is ignored
`studio/sync-merge.ts:36` three-way-picks `duration`. But `duration` is derived from clips
(`studio/model.ts:85`, `withClips`).

**Reproduction:** `/tmp/n8opus-probe/duration.test.ts`. Local moves the last clip +2 s and remote
moves a different clip past the end. This gives one conflict, `episode:duration`
(23.786 vs 30.1965), so the merge is not `ready`. Choosing "This device" still yields 30.1965,
because `Math.max(..., clips.end)` overrides it.

This blocks merges of independent edits behind a meaningless decision.

**Fix:** drop the duration pick and use `max(.1, merged clip ends)`.

**Check:** the probe asserting zero conflicts.

### F4 (low): `publishSync` leaks its lock if `readSync` throws
`studio/sync-client.ts:40` acquires the sync-state flock, then calls `readSync` *outside* the
`try/finally` that unlocks it. A corrupt or mismatched state file, or a schema failure, leaves the
lock held. Later sync actions then wait out the 10 s timeout until restart.

**Fix:** move the `readSync` call inside the `try`, as `prepareSync` and `refreshSync` already do.

### F5 (low, overlaps N9 cache policy): transfer staging is never cleaned up
`SyncAudio.swift:85-87` writes a full copy of every uploaded part to
`app:/data/sync-transfers/upload/`, and nothing deletes it. Uploads re-read the source each time,
so these files are never reused. Download parts in `sync-transfers/download/<hash>/` also stay
after a successful `syncAssemble` (`:96-126`). A repo-wide grep finds no cleanup.

Each synced recording therefore costs roughly 2–3× its size on device, without limit. That is a
transient-staging leak, separate from the deferred N9 retention policy for cached branches and
recordings.

**Fix:** delete the upload part after its PUT succeeds (or after `finish`), and remove the
download folder after the atomic move.

### F6 (low): `mergeParents` is not cleared when a lost publication is found
`resolveSync` (`studio/sync-client.ts:53`) clears `pending` when the lost publication `arrived` and
was published, but it does not clear `mergeParents`. `publishSync` does clear it on success
(`:46`). So the next `prepareSync` attaches stale merge parents. This only adds redundant
ancestry edges, but it differs from the normal success path. `restore-local` (`app.ts:430`) also
keeps `mergeParents`.

## UX and design feedback (native)

Basis: the current completed Mac capture `navigation-n8-sync-macos.png` from candidate run
c6f4ba54, and the contract.
- **Raw conflict values.** Conflict cards show `This device: {"gain":0.6}` / `Cloud: {"gain":0.8}`
  as raw JSON (`sync-workbench.ts:26` `describe`). N7 already set a standard of
  "original/new volume plus dB". Conflicts should read like audio: dB, speaker, line text and
  time, with a per-conflict "Hear A / Hear B here" button. Today the hear-here buttons live in a
  separate "changes" list.
- **Choices are hard to see.** The card heading is a lowercase group name ("volume") with no
  passage identity. The selected answer is shown only through `aria-pressed`. In the capture,
  taken right after `Keep this device` was tapped, neither button looks selected. Give the chosen
  side a visible selected state and a decision count ("1 of 2 decided"), and gate the merged
  button on that count.
- **A/B layout.** A/B are two full-width stacked buttons rather than one A/B switch. That works,
  but it is less immediate than the rest of the editor's single-transport model. The listening
  label and real envelopes are good.
- **Cast backup copy.** In `cast-sync.ts:28` the backup show copies `remoteId`/`remoteRevision`, so
  "Before cast reconciliation" is still linked to the cloud show. It will show a cast conflict
  again and could be used to save against the cloud show. Optimistic revision checks keep this
  safe, but the backup should probably be unlinked.
- **Adopting another device's Send.** `mergeReview` adopts the remote `pending` Send package
  (`sync-review.ts:23`). Another device's uncertain delivery can then be checked or retired from
  this device. That is consistent, but it may surprise the user; consider keeping pending Send
  packages local to each device.

## Service, MCP, providers and security (inspected, no new defects)

- **Scopes and visibility.** `syncToolAccess` scopes hold: publish/choose are owner-only, propose
  retains a branch only (`mayPublish=false`), and the `server-sync:` namespace is reserved.
  REST `/v1/sync/*` (`service/sync-api.ts:65-83`) gates by owner or read/generate scope.
  `tools/list` filters by scope.
- **Shared visibility.** Agent tokens are account-wide (not per show), so hash-addressed blob
  reads are not a cross-tenant exposure in this single-owner model.
- **Bounds.** Body limit is 20 MiB, parts 4 MiB, snapshot 16 MiB. Range handling rejects suffix
  ranges with 416 (acceptable).
- **Upload integrity.** Uploads verify each part digest, the whole digest and PCM duration.
  Generation fencing protects restarts. Repair never generates audio.
- **Prepare.** `prepare` registers existing job WAVs with no provider call. One edge (inferred,
  minor): if an agent prepared revision N as a proposal and the owner later prepares N+1, the
  base points at N while head is null. The CAS `head===base` check then fails, so the owner seed
  stays unpublished.
- **Budgets/provider fixes.** N7 fixes (fenced workers, refusals, settlement, cache invalidation)
  are untouched by N8 diffs. I did not reopen them.

## Evidence status at cutoff (04:53 CST, read once)

| Item | Status |
|---|---|
| Data suite (my rerun, pinned Bun) | **266 pass / 0 fail / 2,546**; `tsc --noEmit` clean |
| `n8-candidate-native-mac.log` (run c6f4ba54, current manifest) | **Complete, passed**: manual offline edit, explicit conflict choice, lost reply + third head, fresh store, history-only repair, local fork, cast reconcile, 0 provider calls |
| `n8-candidate-repro-mac.log` | **Completed** separate-workspace Mac build (shared SDK/deps, not a fresh machine) |
| `n8-candidate-build-{mac,ios}.log` | Completed builds |
| `n8-candidate-native-ios.log` | **Pending** (empty) — not counted |
| `n8-candidate-all-mac.log` | **Pending** (header only) — not counted; the deletion-stack rerun is still unproven |
| strict iOS verify, 4 Send/recovery variants, `n8-candidate-acceptance-results.json` | **Not started / absent** |
| iOS sync/cast captures (04:50/04:53) | Being written by the in-progress iOS run; not inspected as evidence |

Provenance:
- The prior `n8-ready-native-{mac,ios}` passes predate the final correction.
- The candidate native-Mac pass covers the current manifest, but its scenario cannot catch F1:
  head equals base at adoption.
- Long-form native archive performance, the native cold link, visual accessibility, deployment
  smoke and AppDrop build 11 are still release gates.
- The 650-clip probe is not native performance evidence.

## Documentation

`README.md:38` still calls sync "the next milestone, N8". `VALIDATION.md:104` says cloud sync is
future work. Both should be updated with the N8 resolution. `docs/N8-IMPLEMENTATION-NOTES.md`
accurately separates pending from completed evidence.

## Deferred / N9 (not N8 defects)

The following are authorized later scope:
- pronunciation research
- music beds
- expanded verification
- voice cloning
- real cache and retention policy (F5 only calls out transfer staging, not cached branches)
- long-form payload and performance work (for example, `syncHash` re-hashes every recording on
  each Share)

Physical-device, Bluetooth and live-model quality remain unverified.

## Required before acceptance

1. Fix F1, with tests for both variants, and add a native pre-adoption third-arrival step.
2. Fix F2–F4, preferably F5–F6 too, and the conflict-card presentation.
3. Get green complete runs of the pending all-Mac, iOS sync, strict iOS and the four Send/recovery
   variants on the corrected manifest.
