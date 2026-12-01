# Astra — cumulative N8 final review

Reviewed 2026-11-18. **Verdict: hold N8 acceptance.** A reachable cached-recomparison action still silently reintroduces locally deleted adopted audio. The normal branch-selection path is corrected, but the recovery action offered by the UI bypasses that correction. There is also a confirmed archive-size contract mismatch and a mutable decoded-cache integrity gap. Passing unit tests and completed Mac evidence do not negate these findings.

## Provenance and boundaries

Read `final-gate.md` first. Starting and ending source verification: **221 files**, SHA-256 **5ab98732b8297fb7904dca2dd844191158c0c97b3a4ccba127951cf9b5cb136c**, using `python3 tools/source_fingerprint.py --manifest .tools/n8-final-source.json`. The documentation manifest has the same SHA-256. Supplementary `.dockerignore` hash matches **2654d594f244bf19d7a4ca2b8d954430dc0b40b215166938a0658f6f1a8e554d**.

This review covered the cumulative project, including native contracts/navigation/workspace/audio, model/history/review/takes, providers/security/MCP/budgets, sync/recovery/transfers, packaging, tests and documentation. Read the initial correction resolution and final gate, not other reviewers' current final reports. Only this report was written; probes ran from stdin, with in-memory storage/SQLite or the existing fixture's temporary isolated service directory. No source/test/index/vendor edits, commits, native builds, UI drives, deployments, real credential reads, external provider calls or delegation. No signals were sent to the user's Mac PID 11595.

All executed Bun commands used `.tools/bun/bun-darwin-aarch64/bun` and `EXACT_FEEDBACK=0`.

## Confirmed findings

### A1 — High: “Recompare cached branches” restores deleted adopted audio without a conflict

**Locations:** `studio/app.ts:446`, `studio/app.ts:453`, `studio/app.contract:3478`; obsolete duplicate reopen implementation at `studio/app.ts:456`.

The normal `compare` action computes its ancestor from both `state.base` and all integrated `mergeParents`. The earlier-returning `reopen` action instead spreads the old comparison, updates only its local fingerprint, and clears choices. It retains the old ancestor even after adoption has advanced the integrated ancestry. The UI explicitly offers this action when local edits invalidate the comparison.

**Independent reproduction:** reused the isolated service/storage setup from `service/sync-corrections.test.ts` through stdin, exercising `answer('syncAction', ...)`, not a hand-written merge approximation:

1. Refresh the seed, change local clip 1 gain to 0.4, and Share.
2. Retain a remote branch based on the seed that adds an imported passage.
3. Compare that branch and adopt the merged edit.
4. Delete the newly adopted passage locally.
5. Read Sync status: `Local edits changed. Reopen this comparison to hear the latest versions.`
6. Invoke `reopen`, matching **Recompare cached branches**, then adopt the merged edit again.

Observed: both adoptions and deletion return `ok: true`; reopened status reports `ready: true`, `conflicts: []`; the deleted passage is back in the saved project. This is an audible content regression, not merely stale UI. Histories/backups make recovery possible but do not make the silent restoration acceptable.

The existing regression selects `compare` again after deletion, so it misses the actual recovery button. That regression passes, and the parent fix is valid for that path.

**Fix/check:** centralize comparison construction for online compare and offline reopen. Recompute the ancestor from the current integrated ancestry; for cached reopen, use the cached graph and fail closed when a required ancestor is unavailable. Preserve publication authorization independently—do not replace it with a newly discovered unheard head. Remove the duplicate unreachable reopen block. Add the above source regression and native coverage of the displayed recovery button, including offline operation, multiple integrated branches and a third published head.

### A2 — Medium: service accepts branch responses that exceed the native download cap

**Locations:** `studio/app.ts:410`; `service/sync.ts:25`; `studio/sync-client.ts:48`, `studio/sync-client.ts:publishSync` and `resolveSync`.

The service permits a canonical snapshot up to 16 MiB, while native `syncHttp` imposes `maxResponseBytes: 8*1024*1024` on branch JSON. Publication and uncertain-publication resolution both fetch the full saved branch before clearing the pending operation; Refresh also downloads the complete head.

**Independent probe:** an in-memory `CloudVersions` instance accepted and published a valid ordinary packed fixture with 2,300 direction entries of 4,000 characters each. The serialized branch reply was **9,232,959 bytes**, above the native **8,388,608-byte** cap. All review fields passed the real validator; no provider or native runtime was involved. The synthetic directions isolate the size mismatch; sufficiently large retained history/review has the same transport contract.

**Impact:** the protocol allows an owner to publish a version a fresh native client cannot fetch. For a native publication that reaches the server, the subsequent fetch can fail before the local outbox is settled; checking the result uses the same oversized response. This native failure is inferred from the explicit transport bound, not claimed as a device reproduction.

**Fix/check:** establish one shared archive/wire budget with room for the response envelope and UTF-8 expansion, or download large archive bytes through bounded file transport before validation. If lowering the supported size, reject during local preparation before publishing. Test just below/above the native boundary, including a successful server publication followed by a lost reply and recovery. Raising the cap alone needs native heap/CPU evidence.

### A3 — Medium integrity invariant gap: verified branch metadata is frozen, decoded memo is mutable

**Locations:** `studio/sync-client.ts:33`–`39`; `studio/sync-format.ts:validateCloudSnapshotAsync`; `studio/document-codec.ts:decoder` finish.

`checkedBranch` freezes `metadata` but stores a separately parsed `decoded` value in `branchDecoded`. Validation reparses the review, so freezing metadata does not freeze that decoded review. The decoded document wrapper and states array are also mutable, although individual editing projects/snapshots are frozen. `decodeCloudBranch` returns this shared memo directly.

**Independent probe:** cache a valid branch, decode it, assign `decoded.snapshot.review.directions.injected = 'not in authenticated archive'` and `decoded.document.cursor = 999`, then call `readCloudBranch` and decode again. The on-disk byte hash still verifies, but the decoded result retains the injected direction and cursor 999. The authenticated branch's directions remain `{}`. `Object.isFrozen` returns true for the branch, false for the decoded result, review, document and states array.

This proves the exported cache boundary can return data that is no longer represented by verified bytes. **I did not identify a normal current UI caller that performs these mutations**, so user-visible corruption through an existing flow remains an inferred risk, not a second reproduced user journey.

**Fix/check:** make the shared decoded result immutable at its ownership boundary, including review collections and document containers; use readonly types to expose that contract. Avoid a generic deep walk through lazy project getters that materializes all layouts. Test attempted mutation, same-byte reread and independent callers; confirm that cache hardening retains the bounded-memory behavior.

## Mechanism assessment and residual risks

**Canonical streaming hashes:** reviewed `stable-json.ts` and `sync-hash.ts`. Streaming respects integer-key enumeration and avoids splitting a surrogate pair at its normal chunk boundary. Cloud-version hashing escapes each canonical chunk as content of the wire's JSON string. An independent deterministic probe compared **150 generated JSON values** against Node SHA-256 of the legacy canonical/wire representations, including escapes, Unicode, lone surrogates, nested arrays/objects and numeric keys: all matched. Instrumented scheduler counted **602 yields**. An injected rejection on yield 3 propagated from a large hash instead of returning a partial digest. This supports identity preservation and cooperative interruption; it is not full native task-cancellation certification.

**Asynchronous validation and lazy decoding:** sync and async validation share the same generator, avoiding divergent ownership/media rules. Editing layout expansion remains an LRU of four layouts; `identifyProject` preserves getters during history adoption. These changes address the prior whole-history retention failure. One strong branch-cache entry and a WeakMap decoded memo are preferable to retained full branch strings. Disk bytes are reread and SHA-256 checked before a hit; altered bytes undergo identity verification and validation. Global cache sharing is keyed by immutable version and checks episode ownership, not merely a path/mtime. A3 is the remaining decoded ownership hole.

“Bounded turns” is not a universal latency guarantee: JSON parse/stringify, Zod review parsing, decoder pool setup and individual JSON string tokens still run synchronously. `freezeArchive` also spreads all children of an object into its queue. These are residual size/latency risks, not evidence that the repaired 650-clip case still crashes. Profile them in N9, with cancellation and memory measurements on broad review/pool dictionaries as well as many timeline states. No explicit AbortSignal is threaded through these archive APIs; scheduler rejection is the interruption evidence established here.

**Integrated ancestry:** service discovery uses the union of integrated roots and rejects multiple lowest common ancestors by returning null. Publication still compares the explicit authorized base with the actual head. `mergeAncestry` keeps prior integrated parents until a retained/published upload summarizes them; failed/lost-reply publication retains the uploaded version as ancestry. This is substantially better than treating the publication base as the entire merge base. The 64 additional-parent cap is explicit. It does **not** bound total ancestor graph traversal: `service/sync.ts:51` traverses the full graph, and `cachedSyncAncestor` walks ancestors separately for each common candidate (quadratic work on a long chain). Treat graph-size budgets/cancellation and offline ancestry indexing as performance risks; do not describe all graph work as bounded merely because parent fan-in is capped. A1 is the actionable semantic failure.

**Publication authorization:** the recorded `publicationBase` is not silently advanced by Refresh. The before/between/after-third-arrival tests pass, and completed enhanced Mac evidence exercises a third arrival before adoption. Keep this property when fixing A1. Recomputing ancestry must never grant authority over an unheard head.

## Cumulative coverage and correction disposition

| Layer | Assessment |
|---|---|
| Navigation/workspace | Source-qualified routes and edits, persisted listening bookmarks, cached ownership and canonical cold Sync links are present. Mac library/score/detail and iPhone push/Back are distinct native workflows. Independent navigation/data suite passed; current iPhone final interaction acceptance is still pending. |
| Audio/live ownership | Reviewed Swift source bounds, normalized recordings, bounded rendering, gain smoothing/fades, playback tickets/generations and app audition ownership checks. Contextual A/B, whole-version comparison and paused return-to-episode form a coherent audio-first workflow. No new confirmed renderer defect; no physical-device/Bluetooth/output-quality claim. |
| Data/history/takes | Compact immutable editing projects retain complete histories, portable origins and allocator advancement. Imported passage IDs remain stable. Restore points reuse origins. Takes distinguish audition, local adoption and cloud choice; split restrictions and ripple consequences are explained. Existing correction tests pass. |
| Review/Send | Delivery-plus-note context keys preserve two original revision-1 notes without rewriting exact payloads. Combined Send/lost-reply/reopen regression passes. Heard source/gain/mute/solo context is preserved. Recovery merges only its episode's review entry while holding project then review locks; unrelated episode receipt regression passes. |
| Service/providers/budgets | Reviewed Fish/OpenAI/xAI boundaries, bounded provider replies, transcription source ownership, durable task journal, reservation/settlement and renewable worker fencing. Unknown submissions remain reserved and require review; cancellation only clears queued work. Defaults and owner billing controls remain explicit. Tests use simulated provider transport; no live quality, pricing or provider-behavior certification. |
| Security/MCP | Explicit per-tool read/propose/generate/owner mapping, rechecked agent expiry/revocation, owner-only publication/keys/budgets and authenticated audio routes. AES-GCM key storage and redacted configuration status are implemented. Agent proposals cannot approve themselves. This is the intended pre-GA owner/scoped-agent model, not a claim of GA organization isolation. |
| Sync/transfers/recovery | CAS publication, durable outbox/retirement, binary part hashes, full recording hash/duration checks and source-specific recoverable apply intents are present. Upload staging is removed in finally; completed assembly removes download staging; incomplete pieces remain resumable. A1/A2 prevent acceptance. |
| Packaging/docs | Normal Dockerfile includes the shared TS/JSON closure. Coolify bundle includes console HTML and enforces its encoded argument budget. Completed final container smoke supports both fixes. README still accurately describes public N7/build 10 and N8 as upcoming; update delivered scope only after acceptance/deployment. No migration requirement is imposed. |

Initial corrections for third-head publication, exact delivered-note contexts, foreign allocators, stable adopted IDs, restore origins, unrelated review receipts, independent end extensions, lock release, lost-reply ancestry cleanup, cold links and transfer staging are supported by source and the independently passing suite. The deletion correction is only partially complete because of A1. Packaging corrections have final completed image evidence. Conflict presentation/history seeking corrections exist in source, but final iPhone visual/accessibility evidence is not yet complete.

## Audio UX feedback (separate from correctness findings)

The distinctive strength is listening in a stable context: script passage, take, history and cloud comparisons use the same audio ownership model, with explicit local adoption and later sharing. Heard-note references make critique auditable after timeline edits. Preserve these semantics as features grow.

Inspected existing `navigation-n8-sync-macos.png` and `navigation-n8-sync-ios.png` without driving a UI. Mac shows speaker, time, passage text, percent/dB, decision count and a visible selected choice. The retained iPhone image still shows the older generic “volume” card and must not certify the current corrected conflict UI. Both captures keep the active audition and paused episode-return state visible.

Practical refinements: keep a compact unresolved-decision summary and next-conflict action near the audition controls on small screens; preserve per-passage A/B windows and changed-position audition for moves. On long episodes, show the archive-processing phase and progress without implying the app is stalled. The current Mac scale completion is functional evidence, not proof of an intuitive response time. Do not require the user to understand merge-base terminology to recover a stale comparison—the recovery button itself must be correct.

## Evidence cutoff and release status

Read coordinator results once at **2026-11-18 12:09:33 UTC**; read the corresponding completed logs/stderr, and final container logs. Did not poll later or count partial logs as passed.

- Independent full data run: **280 pass, 0 fail, 2,622 assertions across 76 files**, 23.61 seconds. Independent `bun run typecheck`: clean.
- Final coordinator: **Mac build, iPhone Simulator build, enhanced Mac sync, Mac scale all exit 0**. Both build stderr files explicitly identify the frozen 221-file hash. Development/simulator signing and shared pinned dependencies are not fresh-machine/physical-device release proof. Builds warn about absent Metal toolchain and platform accent styling; they still complete using documented fallbacks.
- Enhanced final Mac sync log confirms offline manual edits, explicit conflict choice, third-head preservation before adoption, lost-reply recovery, canonical cold link, imported hash, second storage, history-only repair, local cloud fork and cast reconciliation; provider calls 0.
- **Final Mac scale:** 650 clips, 501 → 503 states, **1,686,605 bytes**, **166,769.645 ms** whole workflow including UI-driver overhead, provider calls 0. Synthetic repeated bundled recording, not 650 distinct recordings. This supersedes the earlier 157.9-second pre-ancestry run for current-source Mac functional evidence. Do not convert the total into a per-action latency claim.
- Final Docker and Coolify logs end in successful image exports. Smoke reports health/console/owner providers 200, pairing controls/CSP present, authenticated missing-episode Sync 400, provider calls 0 for both. A 400 here is expected route handling, not proof of a successful full archive transfer.
- **Pending at cutoff:** final enhanced iPhone sync and long-form fixture, full Mac suite, strict iPhone verification, all four final Send/recovery variants, current separate-workspace rebuild evidence, release/deployment/AppDrop 11. Current iPhone corrected conflict screenshots and accessibility acceptance remain required. Physical device, Bluetooth and live-provider quality remain unverified.

N9 pronunciation, music, evaluation/verification, cloning, retention and performance are authorized later work. `.tools/n9-preparation` prototypes are not delivered features and their absence is not an N8 defect. A1 and A2 concern existing N8 correctness/interoperability, not optional N9 polish. Fix those, harden or explicitly resolve A3, rerun targeted regressions and finish same-source native/release gates before accepting N8.
