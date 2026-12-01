# Astra — independent cumulative N5 review

Review date: 2026-11-17. **N5 should remain open.** I found three implemented-scope issues: competing comment drafts can overwrite newer text, definite Send rejection can permanently trap a package, and a failed import masks subsequent saved-note feedback. The full Mac run has already reported a failure; neither full native run had a final report at my last inspection.

I reviewed the cumulative native Contract/controller, all first-party TypeScript data modules, Swift playback/import/render/export modules, service/production/takes/store/Fish/worker/MCP paths, deployment helpers, data and native workflow tests, and the three current N5 captures. I read `studio/AGENTS.md`, the execution roadmap, the current N4 resolution and N5 gate. I did not read other N5 review reports or delegate. N4's final clean resolution is the baseline; its earlier incomplete gates are not outstanding findings.

## Prioritized findings

### 1. P1 — Returning from a note detail can expose an older editable comment and overwrite the newer critique

**Evidence:** `studio/app.contract:1937–1954` retains the outbox's `MarkerEditor`; `:1977–1990` creates another editor for the same note on the pushed detail. Both use `MarkerEditor` at `:2479–2495`, whose `state note = marker.comment` initializes once. The entire navigation stack is rendered at `:1581` onward. Updating `workspace` does not synchronize the existing editor's local `note`. The SDK documents this exact behavior in `vendor/exact/docs/contract-for-agents.md:723–728`: a child state's initializer runs once and later refreshed props do not reset it. `studio/app.ts:378` accepts a comment without an expected note version and increments the current stored version.

**Reproduction sequence:** create one note; enter “A” in its outbox editor; open that note's addressed detail; change its comment to “B” and let it save; go Back. The already-mounted outbox editor still owns “A”. Typing another character submits that stale full text, replacing “B” as a newer version. With one note, the outbox editor's condition remains true throughout (`m.last` initially, then `markerSelected == m.id`), so this does not depend on a list remount. The same split ownership can make displayed text disagree with the package prepared from persisted notes.

This is a source/SDK-semantics finding, **not a newly driven native reproduction**; UI driving was prohibited. It affects the ordinary new N5 detail workflow, not historical migration or cloud conflict scope.

**Feasible fix:** share one optimistic comment draft per source/note across both surfaces, or synchronize/remount the inactive editor when its stored version changes while preserving the active editor's typing/caret. Avoid blindly resetting the active field on every autosave. Add an expected-version check or equivalent stale-editor protection at the mutation boundary.

**Required regression:** outbox A → detail B → Back displays B → append C → reopen/reload and preflight all show BC. Exercise the reverse transition, next/previous traversal, and a delayed save. Existing N5 navigation tests edit in the outbox and only read the detail, so they miss this path.

### 2. P2 — A definitely rejected package becomes an unrecoverable “uncertain” delivery

**Evidence:** `studio/app.ts:117–145` freezes the unvalidated package, writes `attempted:true` before the request, and leaves it set for every failure. `:305–308` refuses discard for any attempted package. `service/production.ts:141` rejects more than 1,000 notes, while local capture has no matching limit and staging includes all active notes plus previously sent tombstones. `api` at `studio/app.ts:75–80` reduces response status to an error string, losing the distinction between rejection and unknown delivery.

**Independently reproduced without network or disk fixtures:** I used the real `answer` functions with in-memory storage and 1,001 valid captured notes. A fetch stub passed the frozen payload through the actual `Production.feedback` schema and returned its definite 400 rejection. Preparation succeeded; Send failed; discard returned “This package may have arrived”; deleting one live note and preparing again still yielded the same attempted ID and **1,001 frozen notes despite 1,000 live notes**. Retrying cannot succeed, and the UI cannot replace the package. The probe used no provider or deployment connection.

The same design also labels a missing local pairing credential as potentially delivered even though `api` has not called fetch. Supplying a credential can resolve that case, but it demonstrates that `attempted` is not a delivery-outcome model.

**Feasible fix:** validate the complete outbound package against shared service constraints before freezing/attempting it, and distinguish local failure, authoritative non-acceptance, uncertain delivery, and acknowledgement. Permit replacement only after a trustworthy non-acceptance result; retain exact same-ID retries for network loss/ambiguous responses. For already-uncertain packages, a server-side receipt/rejection reconciliation operation should establish the outcome before abandonment. A generic proxy 4xx alone should not be treated as proof of non-delivery.

**Required regression:** boundary-sized packages, definite validation rejection followed by repair, missing credentials before fetch, and accepted-but-response-lost retries. Preserve the existing one-receipt/idempotency guarantee. Also decide how successive deliveries remain possible once retained notes/tombstones reach the service limit; merely limiting new captures is not sufficient recovery.

### 3. P2 — Import errors persist indefinitely and hide later saved-note feedback

**Evidence:** `studio/app.contract:717–718` derives `importError` from the last `recordingImported` result whenever `importingOwner == project.src`. There is no acknowledgement/reset after leaving Import or resuming successful playback. `transportError` gives it precedence over other feedback, and `ListeningBar` at `:2687–2690` renders `notice` only when `error == ""`.

This is now backed by the running cumulative Mac log: `.tools/n5-all-mac.log` reports **FAIL** for “global feedback stays visible while browsing and a bad import leaves the episode intact”, `studio/continuity.test.contract:87`, because `transport-notice` is absent. The workflow imports a corrupt file, closes the sheet, successfully resumes listening, browses the library and marks Praise. The old import error still occupies the only feedback slot. A successful later import is currently the way to replace that stored failure.

**Feasible fix:** make the import failure dismissible/scoped to the import attempt while retaining enough feedback to explain the failed operation; allow a new saved-note status to appear independently of a retained historical error. Do not simply suppress current playback errors or weaken the saved-note assertion.

**Required regression:** finish the existing failed-import → browse → play → Praise scenario on both hosts, verify the note was actually saved to the intended source, and verify genuinely current audio failures remain visible.

## Verification and objections to the current gate

- Independently ran pinned Bun TypeScript checking and the full service/data suite: **79 pass, 0 fail, 545 assertions**, across 18 files. Tests use mocked providers and isolated local fixtures. No app/service/test source was edited.
- Independently checked SHA-256 for all **85 entries** in `.tools/n5-source.json`: every entry matched. The declared aggregate fingerprint is `5edb8287dbedf8267f527c9c93480f3b9fc8e1c103e19a6c2b9a48d4531e5c4e`; my validation compared the individual file hashes.
- Read the complete focused logs: four offline workflows pass on each host; the separate frozen Send/receipt/reference-audition workflow passes on each host. These support those scenarios, not every transition between them.
- Read the Contract diagnostic log: the existing platform-accent warning remains. I did not run a compiler command that could regenerate files or run native builds.
- At the last full-log inspection, Mac had completed app 23/23, actions 1/1, audition 6/6, then continuity **3 passed, 1 failed, 1 iPhone-only skip**, and had entered passage tests. This is a partial, already-failing run, not a green full regression. The iPhone log contained its startup/keyboard note and no final workflow/layout/relaunch report. **Strict iPhone remains unverified for this gate.** Read both completed reports after the parent run ends; exit status alone is insufficient.
- The focused iPhone logs explicitly mention minimized simulator keyboard state. The tests' Apply action and the header placement are useful evidence, but the static capture is not proof of software-keyboard geometry on a physical phone. The clean N4 result remains valid for its frozen sources.
- Add native receipt/history explicit cold-link and unavailable-detail scenarios, not only note bookmark reload and direct pure-function URL checks. Add delayed Send/preflight replies after navigating away, including returning to the same source, and picker completion after cancelling/reopening Import. Data-lock tests do not exercise those controller lifetimes.
- The separate mocked native Send helper is outside default suites. Keep its reproduction procedure and fixture shutdown explicit, and include it in the milestone gate after relevant fixes so a default regression pass cannot silently omit delivery UI.

## Cumulative architecture and audio-domain assessment

The project has a useful audio identity model: immutable source recordings, revision snapshots, source-relative note anchors, explicit current/original/candidate targets, and local adoption distinct from cloud publication. `commit` records the real restored parent and preserves abandoned states. Reference audition reconstructs the captured mix rather than substituting the currently adopted take. These are substantive audio behaviors, not just navigation conventions.

The Swift path keeps a single live owner, ordered playback tickets, bounded PCM buffers and a shared live/export mixing kernel. Source validation, gain/mute/solo handling, safe normalization publication, render-specific clipping reports and paused audition return are supported by source and prior audio tests. N5 does not change that engine. I make no new physical-device, acoustic timestamp, background-interruption or long-session memory claim.

The service's transactional reservations, immutable episode/cast snapshots, versioned feedback, exact duplicate delivery comparison, retained uncertain paid work, bounded polling and explicit cloud adoption conflicts are sensible cumulative foundations. REST and MCP use the same production operations. Deployment source bundling excludes runtime credentials; documented persistence and single-worker assumptions matter. I inspected configuration/helpers but did not access credentials, query the hosted service, deploy, or verify live provider behavior. Further provider/assistant/universal-MCP and conflict-audition work remains future scope.

The iPhone note capture gives the task a clear hierarchy: speaker, captured revision, quote, critique and direct listening. The Mac captures show the same narrow centered form and substantial unused space. Wide score/detail composition is explicitly N6, so that alone is not an N5 blocker. Use that space for the selected moment and its surrounding audio, with related notes/history alongside it, rather than enlarging a comment form.

For subsequent audio polish:

- A point note currently displays `0:00.000 – 0:00.000`; show “At 0:00.000” for points and reserve ranges for selections. State the audible context window so “Hear captured mix” is predictable.
- History's parent identity is correct, but “Earlier state” traverses creation order, not the parent branch. Keep that distinction explicit and offer a direct parent comparison. For a deletion or ripple, auditioning only the resulting state cannot explain the removed material as well as a common-window before/after comparison.
- Receipts should make captured gain/mute/solo context inspectable alongside take/source ranges. A full immutable payload can be correct while its displayed summary is too thin for a listener to understand why the reference sounds different.
- Outline search is a practical entry into long spoken material. Add a clear no-results state; retain the current useful behavior of focusing a passage without seeking.

These design refinements, wide Mac layout, keyboard/accessibility polish, packaging, the known clean-workspace SDK `atomic_try_update` failure, physical output-latency measurement, provider quality, cloud/offline conflict UX, pronunciation and music remain later roadmap gates. No historical migration/backward-compatibility requirement is being imposed. The three findings above concern behavior already exposed by the cumulative N5 app.
