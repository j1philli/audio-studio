# N8 final — Opus independent cumulative review

Reviewer: Opus 5.5 (independent; I did not read the other current final reports).
Date: 2026-11-18.

## Frozen source

- `.tools/n8-final-source.json` and `docs/implementation-reviews/n8/final-source.json` are byte-identical.
  SHA-256 is **5ab98732b8297fb7904dca2dd844191158c0c97b3a4ccba127951cf9b5cb136c**, with **221 entries**.
- At the **start** and again at the **end** of the review, all 221 files matched their recorded hashes (0 mismatches).
- I edited no source, test, index, vendor or commit. The only file I wrote is this report. Probes ran from `/tmp/opus-n8-probe`
  using pinned Bun 1.4.2 (`.tools/bun/bun-darwin-aarch64/bun`) with `EXACT_FEEDBACK=0`.
- Mac PID 11595 (Audio Studio.app) was alive before and after the review. I did not touch it.
- I made no native build, UI drive, deployment, provider call, credential read or delegation.

## Commands I ran myself

| Check | Result |
|---|---|
| `bun test service` (my own run) | **280 pass / 0 fail / 2,622 assertions**, 76 files, exit 0 |
| `bun run typecheck` (`tsc --noEmit`) | clean, exit 0 |
| Probe `cache.ts`: a 501-state / 650-clip archive (1,723,557 bytes) from the scale fixture generator | see F1/F2 |
| Probe `spread.ts`: `freezeArchive` on wide objects | see F4 |

## Verdict

**Accept the N8 data, service and sync layers, with conditions. Final native acceptance is not complete yet.**

- The corrections I was asked to check hold up when I read the code directly:
  - streaming canonical hashes
  - asynchronous validation built on the shared generator
  - integrity of the one-entry branch cache
  - ancestry that includes integrated parents
  - a CAS publication base that is independent of the merge base
- I found **no confirmed correctness or security defect** in these mechanisms.
- I did find **one confirmed performance/UX defect (F1)**. The one-entry cache structurally thrashes on every 3-way comparison interaction. It is not fatal, because it costs time rather than producing wrong output. It should be fixed early in N9, or before GA if conflict-heavy long-form merges are a launch scenario.
- **Native final acceptance is incomplete at my cutoff.** 4 of the coordinator's steps have recorded exit 0. These are still pending:
  - iPhone sync
  - iPhone scale
  - the full Mac suite
  - strict iPhone verification
  - all four Send/recovery variants
- Final GA sign-off must wait for those logs.

## Mechanisms assessed

### 1. Streaming canonical hashes (`studio/stable-json.ts:5-16`, `studio/sync-hash.ts:5-11`)

**Status: correct, with no defect found.**

- **Same output as the old canonical writer.** `tokens()` reproduces what `stableJSON`'s replacer produces:
  - `toJSON` is applied first, called with the key.
  - Integer-like keys come out in ascending numeric order, because the `Object.create(null)` insertion is re-enumerated.
  - `undefined`, functions and symbols are dropped from objects and become `null` in arrays.
  - Circular values throw.
- **Chunk splitting.** `stableJSONChunks` never splits a surrogate pair (`:14`). Because `JSON.stringify` has already escaped any lone surrogate, a chunk boundary can only fall between whole code points.
- **Version hash equivalence.** `cloudVersionHash` (`sync-hash.ts:6-10`) escapes each chunk as a JSON string fragment. This produces exactly `JSON.stringify([episode,device,base,parents,body,label])`, which the service computes at `service/sync.ts:26`.
  - The service sorts `parents` and folds in `base`. The client hashes the stored `parents` returned by `GET /versions`, so both sides agree.
  - The existing test (`service/sync-hash.test.ts:3`) covers escaped Unicode, numeric keys and `Date`.
- **Unhashed fields.** `created` and any passthrough fields are not part of the identity. Tampering with them on disk is harmless, but they are not authenticated metadata.

### 2. Asynchronous validation and decoding (`studio/sync-format.ts:30-43`, `studio/document-codec.ts:137-146`)

**Status: correct.**

- The synchronous path and the async path drive the same `validation` generator. Only the driver differs (`complete` vs `completeAsync`).
- Lazy segment layout stays lazy. `get segments()` uses the 4-entry `expanded` LRU at `document-codec.ts:120`.
- **Remaining single-turn costs (N9):**
  - `cloudSnapshot.parse` runs in one turn, but only over the review, because `document` is `z.unknown`.
  - In `checkNote` (`sync-format.ts:36`), each anchored note does `document.states.find(...)` and rebuilds a `Map` of that state's segments. That is O(notes × states) lookups plus a forced layout expansion per note. With 10,000 markers across many revisions this will dominate.
  - Fix: pre-index states by id once, and memoise clip/asset maps per revision inside the generator.

### 3. One-entry verified branch cache (`studio/sync-client.ts:33-47`)

**Integrity: correct.**
- Every read hashes the bytes on disk.
- A cache hit requires the same `bodyHash` that was recorded for the bytes that were validated or written.
- A miss re-runs the full `checkedBranch`: identity hash, then validation, then freeze.
- Altered bytes on disk are revalidated, and a forged snapshot fails `cloudVersionHash`.
- Concurrent `cacheCloudBranch`/`readCloudBranch` interleavings can only ever store validated `(bytes, value)` pairs, so racing cannot poison the cache.

**Ownership and mutability: correct.**
- `checkedBranch` freezes the zod-parsed metadata, including `snapshot.document` by reference. Callers always pass freshly parsed response JSON.
- Adoption (`importBranchHistory`, `identifyProject`) and opening (`unpackDocumentForEditingAsync({...packed})`) build new objects and do not mutate cached ones.
- The decoded `WeakMap` dies with the evicted metadata, so retained memory is bounded to about one decoded branch plus whatever callers hold. That is the correct fix for the earlier heap abort.

**Cancellation: none.**
- There is no AbortSignal or generation token.
- If a user leaves the compare screen, any in-flight validation keeps running to completion. It holds nothing worse than the sync `flock`, which has a 10 s acquisition timeout for other actions.
- This is acceptable for N8. It is an N9 performance item.

**Performance: see F1 and F2.**

### 4. Integrated-parent common ancestor and publication authorization

**Status: correct.**

- **Merge base.** `mergeAncestry` (`studio/app.ts:413`) unions previous `mergeParents`, the adopted version and the old base, excluding the publication base, and caps the result at 64. `compare` (`app.ts:453`) passes `base ∪ mergeParents` to the service (`service/sync.ts:51-53`), or to `cachedSyncAncestor` offline (`sync-client.ts:77`).
  - Both compute a proper lowest common ancestor: a common node is "older" if it can be reached from another common node's parents.
  - Ambiguous criss-cross bases return `null`, and the UI then refuses a 3-way merge.
- **Reintroduction scenario.** Adopt V, then delete passage X locally, then compare V again or a descendant of V. The LCA is now V. In `mergeTimeline` (`sync-merge.ts:31`), the `!mine` branch then gets `same(r,b)`, which keeps the local removal. If the remote edited X, the result is an explicit "removal versus edit" conflict. So the reproduced bug is fixed by construction, not just by the test.
- **Publication base.** It is `state.head===version ? version : state.base` (`app.ts:454`). It is computed separately from the merge base and only advances to a head the user actually compared and heard.
  - A stale head is handled conservatively: it becomes a retained conflict, never an overwrite (`service/sync.ts:35`).
- **Summarisation of `mergeParents`.** They are cleared only when an uploaded version summarises them:
  - published → `[]`
  - retained → `[version]`
  - resolve arrived → `[version]`
  - discarded or retired → unchanged
- **Ancestor endpoint.** It is owner-gated (`sync-api.ts:77`), checks the episode, and limits roots to 65.

## Findings

### F1 — Confirmed (performance/UX): the one-entry branch cache thrashes on every 3-way comparison interaction

**Code:**
- `compareSync` (`studio/sync-workbench.ts:19-20`) reads `comparison.version` and then `comparison.base`.
- `readCloudBranch` (`sync-client.ts:46`) clears the single cache entry on every miss.
- So in any merge where base ≠ version (the normal case, and the one the scale fixture exercises), each `compareSync` call does **two full revalidations**: identity hash, zod parse, unpack, validation and freeze.

**How often it is triggered:**
- `syncStatus` re-runs whenever the sync or compare screen refreshes (`app.contract:1084-1093`, 1198-1199, 1430).
- Each conflict choice runs `syncChoice` → `selectedSync` → `compareSync`, then refreshes `syncStatus`. That is **4 full validations per tap**.
- `compare` itself costs about 5 validations: fetch V, fetch base (evicts V), `allowSyncAudition` V, then a status refresh reading V and the base again.
- Adopt costs 2 more.

**Measured (probe on the 1.72 MB, 501-state archive):**

| Read pattern | Time | Per read |
|---|---|---|
| 4 reads of the same version (cache hit) | 41 ms total | ~10 ms |
| 4 compare-style pairs (branch, then base) | 2,670 ms total | ~330 ms |
| `cachedSyncAncestor` across 2 nodes | 300 ms | — |

- Bun on Apple Silicon has no `scheduler.yield` overhead, so the native app, and especially iPhone, will be slower.
- The scale acceptance run uses adopt-cloud with no conflict choices, so it does not measure per-choice latency at all.

**Fix:**
- Key a 2-entry cache by `{version, base}` of the active comparison, still bounded by bytes. Or memoise the decoded comparison pair alongside `comparison.fingerprint`.
- Keep the per-read on-disk byte hash; it is cheap (~10 ms here).

**Check:**
- Add a unit test with a validation counter (an injected hook, or a spy on the validator), and assert that `compareSync`×3 performs ≤2 validations.
- Extend `tools/native_sync_scale.ts` with at least one `adopt-merge` and several conflict-choice taps, recording latency per tap.

### F2 — Inferred risk (performance): offline ancestry fully validates every cached ancestor

**Code:** `cachedSyncAncestor` (`sync-client.ts:77`) calls `readCloudBranch` for each node in the graph, only to read `.parents`. Each call is a full decode and validation, and each evicts the comparison's entry, which feeds F1.

**Measured:** about 150 ms per node in Bun. An offline episode with dozens of cached versions takes several seconds before Compare even starts.

**Fix:** an ancestry-only reader. Hash the bytes, then verify `cloudVersionHash` against the stored metadata (the parents are inside the identity), and skip snapshot validation and decoding. Alternatively, persist a verified version→parents index.

### F3 — Inferred semantic risk / UX: restoring a pre-adoption point keeps the adopted branch in `mergeParents`

**Code:** `restore-local` (`app.ts:432`) keeps `state.mergeParents` and `state.base`.

**Scenario:**
1. Device A adopts V, which contains passage Y authored on device B.
2. Device A restores the pre-adoption backup, then shares P. P's parents include V.
3. Device B then compares P. The LCA is V, and B's Y is unchanged from base, so **Y is removed on B without a conflict prompt**.

**Assessment:**
- This is coherent "revert" semantics.
- The opposite choice, dropping V from `mergeParents`, would bring back exactly the reintroduction bug the parent just fixed.
- So this is a product decision, not a code bug. Right now it is silent.

**Recommendation:**
- Say it in the restore confirmation: "Sharing will also undo the adopted branch's changes for other devices."
- Add a test that pins the chosen semantics.
- A smaller, similar case: `openPublishedEpisode` (`app.ts:419`) also carries over stale `mergeParents` and sets `pending:null` without a resolve fence. I found no in-app path that deletes a registered local episode while keeping its sync state, so this is low risk.

### F4 — Inferred risk (low, hardening): `freezeArchive` spreads object values into `push`

**Code:** `queue.push(...Object.values(item))` at `stable-json.ts:19`.

**Measured (probe):** it fails with "Maximum call stack size exceeded" at 1,000,000 values. It passes at 200,000. The input is bounded by the 16 MB archive, and validation runs first, so this is unlikely to trigger. It is still an unnecessary failure mode on a different JS engine or stack size.

**Fix:** replace the spread with a loop: `for (const v of Object.values(item)) queue.push(v)`.

### F5 — Minor (code hygiene)

- **Dead branch.** `syncAction` handles `kind==='reopen'` at `app.ts:446` and returns. The second `else if(kind==='reopen')` at `app.ts:456` is unreachable. Remove it so the two copies cannot diverge.
- **Broad fallback.** In `compare`, `try{findSyncAncestor}catch{cachedSyncAncestor}` (`app.ts:453`) falls back to the offline path on any error, including a semantic service refusal. Consider falling back only on network or HTTP-availability errors.

## UX feedback (innovative and intuitive audio)

- The compare surface is strong:
  - A/B/C listening of local, cloud and merged versions
  - passage-identity conflict labels with speaker, time and text
  - readable gain in % and dB
  - a decision counter
  - explicit "Keep both" only where it is valid
- The no-base warning (`app.contract:3438-3439`) is clear. It does not, however, tell an **offline / uncached** graph apart from a genuinely **ambiguous** base. Suggested wording for the offline case: "Reconnect to find the shared version; merging needs the full history."
- Per-choice latency (F1) is the main audio-UX risk. Each conflict tap should feel instant. On long-form archives it currently costs several full revalidations.

## Evidence (read once at my cutoff, 06:10 CST; not polled)

`n8-final-acceptance-results.json` records exit 0 for these 4 steps:

| Step | What it showed |
|---|---|
| `n8-final-build-mac` | build succeeded |
| `n8-final-build-ios` | build succeeded |
| `n8-final-sync-macos` | offline edit, explicit conflict choice, third head before adoption, cold canonical link, history-only repair, local cloud fork and cast conflict resolved; 0 provider calls |
| `n8-final-scale-macos` | `n8-scale-macos-2e4e6932.result.json`: 650 clips, 501→503 states, 1,686,605 bytes, **166.8 s** whole driven workflow; 0 provider calls |

- The Mac scale run above is on the final source: the manifest's latest edit is earlier than this run. It was **166.8 s against the earlier 157.9 s**. That proves bounded functional execution, not responsiveness (see F1/F2).
- The separate-workspace Mac build (`n8-final-repro-mac.log`) records the final source SHA with 75 matching studio files. The shared pinned SDK still means this is not a fresh-machine build.
- Containers:
  - The normal and Coolify images built and passed smoke tests: health 200, console 200, pairing control, CSP, owner providers 200, missing-episode sync returns 400, 0 provider calls.
  - Both builds finished after the frozen manifest was written. The only manifest files edited near that time are fixture tools, which are not copied into the image.

**Still pending at cutoff — I did not count these as passed:**
- iPhone sync (its log was empty at cutoff)
- iPhone scale
- the full Mac suite
- strict iPhone verification
- all four Send/recovery variants

Release, deploy and AppDrop11 also remain pending. Physical-device, Bluetooth and live-provider quality remain unverified.

## Separation

| Category | Items |
|---|---|
| Confirmed defects | F1 (performance/UX), F5 (hygiene) |
| Inferred risks | F2, F3 (semantic/UX), F4; the `checkNote` O(notes×states) cost; no cancellation of long validations |
| Pending evidence | the iPhone and full-suite acceptance steps and the Send/recovery variants listed above; release, deploy and AppDrop11 |
| N9 scope (authorized, not delivered) | pronunciation, music, evaluation/verification, cloning, retention and performance. Performance should absorb F1, F2, cancellation and `checkNote` indexing. `.tools/n9-preparation` holds prototypes only. |

## Cumulative verdict

All layers were covered without a scope split: native navigation and workspace, audio, data/history/review/takes, service, providers, budgets, MCP ownership, sync, offline, conflicts, transfers, recovery, tests, evidence, packaging and docs.

- **Data, service and sync logic:** acceptable for N8. The new hashing, validation, cache-integrity and ancestry mechanisms are sound, and I found no unresolved correctness defect.
- **Before calling N8 complete:**
  1. Fix F1, or explicitly defer it to N9 with a measured per-choice latency budget.
  2. Read the pending iPhone, full-suite and Send/recovery logs once they complete, and confirm they are green.
- **N8 is not GA-final until then.**
