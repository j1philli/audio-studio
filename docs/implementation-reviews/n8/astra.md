# Astra — N8 cumulative review

**Verdict: changes required.** Two confirmed correctness defects can replace an unheard cloud edit or replay the wrong audio from a delivered note. A third blocks otherwise valid history adoption. Two packaging defects also need correction. Passing baseline tests and native fixtures do not exercise these cases.

Reviewed independently on 2026-11-18, following `gate.md` first. Starting and ending fingerprint checks use `python3 tools/source_fingerprint.py --manifest .tools/n8-candidate-source.json`: **217 files**, SHA-256 **96470d2ad2b26fbd137c0e51519d6b00d568966c2e066fd25a4f4aaabc87f3f1**. Only this report was written in the repository. Probes used temporary files/stores, copied fixture audio, synthetic credentials and mocked or loopback requests. No native builds, UI drives, deployments, paid calls, real credential reads, index changes, commits, child delegation or interaction with Mac PID 11595. Commands used the pinned `.tools/bun/bun-darwin-aarch64/bun`, with `EXACT_FEEDBACK=0`.

**Confirmed findings**

**A1 — P1: refreshing an open comparison silently authorizes overwriting a third arrival.** Primary location: `studio/app.ts:438`; related `studio/sync-workbench.ts:12–24`, `studio/sync-client.ts:30`, `studio/app.contract:3390`.

The comparison stores its selected branch, common ancestor and local fingerprint, but not the published head against which the decision was made. Refresh updates `state.head` without invalidating that comparison. Adoption then assigns `base: state.head`, even when that head is an entirely different, unheard branch. The next Share passes the server CAS because it now names the latest head as its base. This contradicts the UI promise at `studio/app.contract:3459` that a newer cloud arrival becomes a conflict. Server-side CAS itself works; the client substitutes the wrong expected head.

Reproduction: start with the existing `service/sync-native-source.test.ts` fixture. Share local clip 1 gain 0.4; compare the retained branch changing clip 2 to 0.6. Before adopting, publish a third device's branch on the current head with clip 3 gain 0.2. Invoke `syncAction(..., 'refresh', ...)`, then adopt the still-open merge and Share. Both operations succeed; the new published head has **clip 3 gain 1**, replacing the unheard 0.2. The third archive remains retained, so this is an unintended published-state replacement, not destruction of every copy. Temporary probe `/tmp/n8-astra-third-arrival.test.ts` passed 27 assertions and printed `PROBE third gain after stale comparison adoption/publication: 1`.

Correction: capture the expected publication head when opening the comparison. Preserve it through adoption and the outgoing snapshot; refreshing discovery must not advance that authorization. Either invalidate/recompare when the head changes or let publication against the captured head retain a conflict. Add an end-to-end source test and a native workflow with **compare → third publication → Refresh → adopt → Share**, asserting the third head remains published until explicitly reviewed. Also cover a head change between adoption and Share.

**A2 — P1: a Send package collapses distinct heard histories sharing a device-local revision number.** Primary locations: `studio/app.ts:256` and `studio/app.ts:269`; related `studio/sync-history.ts:9–12,28–29`, `studio/sync-format.ts:29–31`.

Per-note mappings correctly use immutable note identities. Preparing and acknowledging Send instead use `pending:<delivery>:<anchor.revision>` and `receipt:<delivery>:<anchor.revision>`. After importing another device's history, two notes can both retain original `anchor.revision === 1` while referring to different local states. `Object.fromEntries` keeps only the last mapping. Receipt audition then resolves both notes to that state. The unchanged note body is insufficient to preserve its heard context.

Reproduced with local revision 1 containing clip 1 at its original position and a note at 1 second; remote revision 1 moves clip 1 to 10 seconds and captures a note at 11 seconds. Import both histories/notes, prepare one package, then acknowledge it with a mocked successful response. Before Send, the local note's reference plan contains clip `1`. After Send, its receipt reference plan contains **no clips**: it plays the remote revision's silence at the local note's time. Send returns `{ok:true,error:''}`. `/tmp/n8-astra-heard-context.ts` printed `local note before Send [ "1" ]`, one pending mapping for revision 1, and `local note receipt after Send []`.

Correction: key pending and receipt context mappings by delivery plus immutable note identity (or another unambiguous per-note identifier), not just the original revision number. Update staging, acknowledgement, history import, archive validation and receipt audition together, preserving exact already-prepared payload bodies. Pre-GA migration support is not required. Test two devices with equal revision numbers and different timing/source contexts, one combined Send, lost acknowledgement, archive upload/download and receipt playback. Assert each note's complete audio plan remains identical before and after delivery, rather than only checking note JSON or gain.

**A3 — P2: importing history does not advance the clip-ID allocator.** Primary location: `studio/sync-history.ts:30`; validation consequence at `studio/document-codec.ts:95–99`; adoption callers at `studio/app.ts:430,434–436`.

`importBranchHistory` carries forward `local.nextClipId` while appending all remote states. If the remote history contains a higher numeric clip ID that is absent from its current timeline, the following commit does not allocate enough new IDs to cover it. Saving correctly rejects the resulting archive because its allocator is no longer above every retained clip ID.

Reproduction: on the remote four-clip fixture, duplicate clip 1 (creating clip 5), delete clip 5, then change clip 2's gain. Compare and adopt that branch on a local document with `nextClipId === 5`. The comparison is ready, but adoption returns **`This history archive is incomplete. Its original file has been preserved.`** `/tmp/n8-astra-history-counter.test.ts` confirmed the failure through the real `answer('syncAction', ...)` path (8 assertions). The input cloud archive is valid; the combined document is what becomes invalid. Existing import tests primarily cover gain changes or additions still present in the adopted timeline.

Correction: merge allocator state alongside history, maintaining `nextClipId` above all numeric clip IDs in every retained state, including remote undone/deleted branches. Preserve existing historical clip IDs and note references. Test remote duplicate/delete and split/undo histories through cloud adoption, merge, restore-point restoration, a subsequent split, serialization and reopen.

**A4 — P2: the ordinary Dockerfile omits required N8 runtime modules.** Primary location: `Dockerfile:7`; immediate imports at `service/sync-api.ts:14–15` (additional sync dependencies are also outside the copy list).

The Dockerfile copies a fixed pre-sync subset of `studio`, while the service now imports `review`, `sync-history`, `sync-format`, `stable-json` and their dependency closure. A production install does not supply those local files. I reproduced the Docker COPY source layout in a temporary directory and ran the pinned Bun bundler with external packages. It exited **1**, reporting `Could not resolve: "../studio/review"` and `"../studio/sync-history"`. No container build was run. The separate native Mac build does not exercise this server packaging path.

Correction: copy the complete required shared source closure, or deliberately build and package the server artifact in a build stage. Check the actual Docker image starts from only its packaged files, then smoke health, console, authenticated sync and MCP with synthetic state and no provider calls.

**A5 — P2: the Coolify bundle drops the pairing console's runtime HTML.** Primary location: `tools/coolify_bundle.py:14,24`; consumer at `service/server.ts:252`.

The helper replaces every Docker COPY with a four-file archive. That archive excludes `service/console.html`, which the server reads using `Bun.file("service/console.html").text()`. Bun's TypeScript module bundling does not embed this runtime file read. Consequently the service can pass `/health` while the browser pairing/configuration page fails.

Reproduction: build the service with the helper's exact Bun bundling flags into a temporary package, run `createService` there with a temporary store and synthetic owner token, and request `/health` and `/` directly. Output: **`Bundle compile exit 0`, `health 200`, `console error ENOENT service/console.html`**. No helper was executed in the repository, and no deployment was attempted. This is a cumulative packaging gap that survives the N7 shell-argument-size correction; it does not reopen that resolved size finding or claim a live hosted observation.

Correction: include the console HTML in the archive, or explicitly import/embed it at build time. Add a package-level root-page assertion alongside health/MCP checks; verify the returned page has its expected pairing controls and CSP. Keep the corrected compressed/split payload and argument-size guard.

**Cumulative assessment and design feedback**

I reviewed the native contract/navigation, app data mutations, model and packed histories, review/Send and audition flows, Swift live/render/import/export/sync modules, shared cast and draft handling, service production/takes, all three provider paths, journal/budgets/worker ownership, scoped MCP/approval boundaries, sync formats/merge/audio/recovery, test fixtures and packaging/documentation. This is an independent all-layer review, not a scope split. It is source/test/static-capture evidence, not a fresh hands-on native acceptance run.

The spoken score, passage-focused editing, reversible performance A/B, heard Fix/Praise notes and one parked transport form a distinctive audio workflow. The Mac score/detail composition and phone Show → Episode → Passage routes are coherent. History retains abandoned branches; the packed codec validates references and bounds; auditions use aligned windows with destination listening for distant moves. Native playback uses a bounded producer/ring buffer and shared mixing kernel rather than rendering a whole episode for each control. Audio transfers verify chunks, whole-file identity and PCM metadata, retain interrupted work, and refuse path/content collisions. Cast reconciliation preserves the old show/scripts and invalidates preparation. These are substantive implemented capabilities.

I inspected the four existing `navigation-n8-{sync,cast}-{ios,macos}.png` captures. Both sync captures visibly show A/B, a current listening label, actual envelopes and one transport. The phone has a native Back/title hierarchy; cast choices use readable voice/control summaries. **Design feedback, not an additional correctness blocker:** sync conflicts still expose raw JSON such as `{"gain":0.6}` and a generic `volume` heading (`studio/sync-workbench.ts:26`, `studio/app.contract:3428–3439`). Give each conflict its speaker/passage/time, display volume as percentages/dB, and show an explicit selected answer plus unresolved count. On the phone the active audition and transport occupy most of the first screen, so clear decision status matters while scrolling. Static captures do not prove VoiceOver order, large-text reachability, selected-state contrast or gesture behavior.

Provider/service review found the intended owner/scoped-agent separation intact in the exercised paths: proposal scope retains branches but cannot publish or choose; owner-only routes handle budgets, keys and billing; budgets reserve conservatively and retain unknown charges; worker generations fence late results; complete artifacts remain recoverable without another synthesis submission. The passing tests include revocation, source ownership, refused/no-op assistant results, explicit Request again and stale worker recovery. I did not repeat resolved N7 findings about those mechanisms. No live provider quality, billing or current external API compatibility is certified by this review.

**Inferred risks and deferred scope**

The gate's 8 MiB native JSON response bound versus 16 MiB service snapshot allowance can make a service-accepted archive unavailable through the native fetch path. This is a documented capacity mismatch requiring boundary/native evidence, not a newly reproduced long-form failure here. Unbounded accumulated histories and retained originals also need the planned N9 payload/performance and reachability-based retention work. The source 650-clip/501-state probe is not native performance evidence.

`docs/N9-PRODUCTION-PLAN.md` explicitly defers pronunciation research, music discovery/beds, expanded verification and transcription of uploaded/imported recordings, capability-driven cloning and real retention. Their absence is not charged as an N8 defect. Pre-GA compatibility is not required. Physical-device, Bluetooth, perceptual quality and live model results remain unverified rather than implicitly passed.

**Checks and acceptance provenance**

Independent checks in this review:

- `EXACT_FEEDBACK=0 .tools/bun/bun-darwin-aarch64/bun test service`: **266 pass, 0 fail, 2,546 assertions**, 74 files, exit 0.
- `EXACT_FEEDBACK=0 .tools/bun/bun-darwin-aarch64/bun node_modules/typescript/bin/tsc --noEmit`: exit 0, no diagnostics. This is the repository's configured TypeScript scope, not native/contract compilation.
- Three temporary source probes reproduced A1–A3; two temporary package probes reproduced A4–A5. No production source or test was edited.

Native acceptance logs were inspected **once**, at **2026-11-18 10:52:10 UTC**, with no polling or waiting for the coordinator:

| Evidence at cutoff | Status and provenance |
| --- | --- |
| `.tools/n8-candidate-native-mac.log` | Completed enhanced Mac sync result: manual offline edit, explicit conflicting gain choice, actual imported hash, both histories, lost reply/third head, fresh store, history-only repair, local cloud copy, cast reconciliation; provider calls 0. |
| `.tools/n8-candidate-repro-mac.log` | Completed signed separate-workspace Mac build. Gate describes 74 studio files hash-checked with shared pinned SDK/dependencies; this is not a fresh-machine build and was not run by this reviewer. |
| `.tools/n8-candidate-native-ios.log` | Empty at cutoff: pending. |
| `.tools/n8-candidate-all-mac.log` | Only `# app.test.contract`: incomplete, not green. |
| Strict iPhone, all four candidate Send/recovery logs, acceptance-results JSON | Absent at cutoff: pending. |
| `.tools/n8-ready-native-{mac,ios}.log` | Both completed prior native sync workflows; actual imported hash, adoption/history, lost reply/third head, fresh store, repair/copy/cast, provider calls 0. These predate the final candidate corrections/enhanced fixtures. |

N7 is completed/staged build 10. I consulted `n7/resolution.md` and `n7/release-gate.md`: they document prior actual full Mac/iPhone successes, strict-phone and focused final-delta evidence with separate source provenance. Those remain useful regression evidence, not same-manifest N8 acceptance. The prior N8 full Mac result had 58 passes, one deletion-stack failure and one platform skip; its corrected current rerun is still pending at this cutoff. I do not count that earlier failure as a newly reproduced defect or call the rerun green.

Remaining release evidence includes the unfinished native runs, native cold-link/long-form checks, accessibility inspection, deployment/package smoke and AppDrop build 11. The public service remains N7 per the gate. Resolve A1–A5 with meaningful regression checks and complete those gates before accepting/releasing N8.
