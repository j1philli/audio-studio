# N7 cumulative review — Opus

Scope: the whole cumulative project, with N6 staged as the baseline and every unstaged or new first-party file treated as N7.
Frozen manifest: `docs/implementation-reviews/n7/source.json` and `.tools/n7-packaging-source.json`,
SHA-256 `bd6afd048cc8b8c01ace12c93037ec92d144cc093155f6fc8bcdcd8d9b68de93`, 181 files.

- **At start:** all 181 file hashes matched.
- **At end:** re-verified (see the footer).
- **No writes** to production, test or vendor files, and no change to the index.
- **No native drives or builds.** No provider or network calls. No secrets were read.
- **Probes:** two read-only unit probes ran from `/tmp/opus-n7-probe` with the pinned Bun.
- **Independence:** I did not read the peer N7 reports.

## Verdict

**Not ready to close N7. Fix one High and three Medium source defects first.** Pending acceptance must also finish.

The architecture is sound in most areas:

- Immutable hash-qualified contexts.
- An exact-base proposal kernel.
- Durable local decisions with separate acknowledgement.
- A journal that never resubmits.
- Fenced receipts.
- AES-GCM key storage and scoped MCP tokens.
- Two-phase grants based on deterministic level checks, never on confidence the model reports about itself.

The in-app assistant is honestly framed as an edit planner. Auto-approval is limited to isolated gain reductions of 6 dB or less.

The High defect is a liveness problem. A sole service whose lease lapses once stops all background work permanently. That breaks the core promise that work continues while the apps are closed.

The Medium defects are about owner control and money:

- An authorized edit that has not been applied yet cannot be declined.
- Deterministic assistant outcomes are recorded as "uncertain" and the request cannot be retried.
- Reserved dollars can never be reconciled.

---

## Substantive findings

### F1 — HIGH (reproduced): a lapsed lease permanently stops the only background worker

**Where:**
- `service/providers/worker.ts:21`: the heartbeat swallows the failed renew and never reacquires.
- `service/providers/lease.ts:20-24`: `guarded` rejects once `expires<=clock()`.
- `service/server.ts:49-56`: `claim()` only runs while `!backgroundActive`, and that flag stays `true`.
- `service/server.ts:49`: the Fish worker shares this guard through `worker.useOwnership(...)`.

**Reproduction** (`/tmp/opus-n7-probe/lease-pause.test.ts`):
1. Start one `TaskWorker` with a 30 s TTL.
2. Advance the clock 31 s with no rival process.
3. Queue a task and call `tick()`.

Results:
- `tick` throws "Worker ownership expired".
- The task stays `queued` and the adapter runs 0 times.
- `owned()` throws.
- `start()` again throws "Worker cannot be started twice".
- `stop()` itself throws, because `release` is guarded.

**Impact:**
- **What triggers it:** the lease uses wall-clock `Date.now`. Any pause or clock jump longer than the TTL triggers it: host or laptop sleep, a VM or container freeze, an NTP step, or an event-loop stall.
- **What stops:** every Fish job and provider task stays queued or waiting. Repair, recover and resume endpoints fail.
- **What the operator sees:** the interval logs "Background task retained for inspection." every second. Graceful shutdown exits 1 because `stopBackground` throws.
- **Recovery:** nothing recovers automatically. A restart is the only remedy.

The standby-handoff tests cover a rival taking over, but not "no rival exists".

**Fix:**
- When a guarded call fails and `acquire()` succeeds for a fresh owner, rebuild the worker with a new generation and run `recoverInFlight()`. That marks in-flight `submitting` work `needs_review`, so nothing is resubmitted. Then reset `backgroundActive=false` so `claim()` can run.
- Make `stop()` tolerate a lease that has already expired.
- Add a test with no rival: expire the lease, confirm the next interval reclaims it, and confirm no `submitting` row is replayed.

### F2 — MEDIUM (confirmed in code): authorized but unapplied edits cannot be declined, ignore rule changes, and get stuck when stale

**Where:**
- `service/agents.ts` `decide`: "This edit is already authorized…" refuses `rejected`.
- `studio/proposal-mailbox.ts` `localDecision`: refuses unless `remote==='pending'`.
- `studio/app.contract:2702-2735`: Accept/Reject render only for `p.status == "pending"`. An authorized proposal shows only "will finish applying when you return…".
- `studio/app.ts:327-330`: a grant is requested for every eligible proposal during a routine "Share state & check proposals".
- `studio/app.contract:827`: application happens only while the Agent screen is showing and playback is paused.

**Scenarios:**
1. **No veto.** A sync issues a grant. The user listens to the A/B on the Proposal screen and dislikes it, but there is no way to decline. It applies the next time they pause on the Agent screen. Turning automatic acceptance off does not stop it, because grants are kept by design.
2. **Stuck forever.** The user edits the episode after the grant. The proposal is now stale and authorized. It cannot apply (`proposalPlan` rejects the base), cannot be rejected, and has no expiry.

**Impact:** the user loses control over an edit that has not happened yet. Stuck entries pile up in the inbox, and the "Undo afterward" promise does not stand in for a veto.

**Fix:**
- Allow a rejection or revocation of a grant before any accepted receipt exists. Record it as `authorization_revoked` in activity.
- Have the native client show Reject for authorized proposals.
- When the rules are disabled, or their revision moves past the grant, either void unapplied grants or ask once.
- Expire grants whose base no longer matches any reachable state.

The "rule changes govern new grants" semantics still hold after application.

### F3 — MEDIUM (reproduced): deterministic assistant outcomes become "uncertain", and the same request cannot be retried

**Where:** `service/providers/assistant.ts:34`. A catch-all turns every post-response failure into `uncertain`. That includes:
- refusals (`assistant-plan.ts:24` throws "declined"),
- unknown clip IDs,
- plans that change nothing (`acceptProposal` → "This proposal makes no change."),
- JSON or schema mismatches.

**Reproduction** (`/tmp/opus-n7-probe/assistant-invalid.test.ts`): a complete HTTP 200 with a no-op plan, an unknown clip, or a refusal each returns `uncertain`. The reason is "…a complete validated result was not retained…".

**Impact:**
- The task goes to `needs_review` and its reservation is kept indefinitely (see F4). `canRecover` is synthesis-only.
- The native request key is `assistantRequestKey(identity, prompt, client)` (`studio/app.ts:426`), so asking the same thing again just reopens the stuck task.
- The user never sees the model's refusal or the real validation reason.

These outcomes are fully received and deterministic. They are not uncertain.

**Fix:**
- After the body is retained, classify outcomes as `completed` with a result, e.g. `{type:'assistant', message, proposalId:null, rejected:'<reason>'}`. Keep `uncertain` for transport or body loss only.
- Surface the reason in the inbox.
- Add tests for refusal, no-op and unknown-clip responses.

### F4 — MEDIUM (confirmed in code): reservations can never be reconciled, so dollar limits drain at quote ceilings

**Where:**
- `service/providers/journal.ts:53` `used()` sums `COALESCE(charged,reserved)`.
- `settle()` (`journal.ts:100`) has no caller outside tests (`grep -rn '\.settle('` finds none).
- There is no route or UI to reconcile.

**Quote ceilings:**
- **Assistant:** `bytes*4 + 61,440` µ$ (`assistant.ts:19-21`), so at least about $0.061 per request. The 4-passage fixture reserved $0.074. A 2 MB context of about 2,000 clips reserves about $8.45.
- **Realtime speech:** reserves at least `4096*30` µ$, about $0.12, per line.

**Impact:** with the $1 limit used in the fixtures, about 13 assistant requests exhaust the provider. The owner's only lever is to keep raising the limit. Completed work keeps reporting "Unreconciled; reservation retained" forever.

The prose says reservations stay "until explicitly reconciled", but nothing can reconcile them. If this is intended N8/N9 scope, record it in the roadmap and the UI. Otherwise, add one of:
- (a) owner-entered settlement per task from the provider dashboard,
- (b) automatic settlement from returned `usage` for the assistant and Realtime, which both retain `usage` in the receipt, against the pinned rate table.

### F5 — LOW-MEDIUM (confirmed): the "Required verified confidence · percent" control has no effect

**Where:**
- `service/approval.ts` `assess` returns `confidence: passed ? 1 : 0`.
- `approvalDecision` compares that value with `minimumConfidence`.
- `studio/app.contract:785-819` and capture `navigation-n7-policy-*` show the field as "98".

**Impact:** any value from 1 to 100 behaves the same. The control implies a graded or model-scored confidence, which contradicts the rule that approval comes from deterministic checks only.

**Fix:** remove the field, or make it read-only ("Checks: pass/fail"). Keep `minimumConfidence` internally fixed at 1.

### F6 — LOW (inferred risk): a complete artifact can be orphaned in a small crash window

**Where:**
- xAI (`service/providers/runtime.ts` sink): replaces the `artifact:'raw'` checkpoint with `artifact:'normalized'`, then removes the raw file.
- OpenAI (`openai-speech.ts`): removes the PCM file after normalization.
- In both cases this happens before the worker's guarded `complete`.

**Scenario:** the process stops between the two steps. Restart marks the task `needs_review`. `recoverProviderArtifact` then rejects it: xAI needs `artifact:'raw'` plus the raw file, and OpenAI needs the PCM file. The finished `<task>.wav` is on disk but cannot be recovered without paying for a new generation.

**Fix:** also accept a `normalized`/`artifact-ready` checkpoint whose WAV exists and matches the recorded duration. Alternatively, delete intermediates only after `complete`.

### F7 — LOW (inferred risk): agents can pre-claim the assistant's proposal keys

**Where:** `service/agents.ts` — proposal keys are `UNIQUE(episode, request_key)`. The assistant uses `'assistant-task:'+taskId`. `list_provider_tasks` shows task IDs before the worker runs.

**Scenario:** an agent with `propose` scope posts a proposal with that key. The assistant's `propose` then throws "already names different changes" and the task becomes `uncertain`, with its reservation kept.

**Fix:** reserve the `assistant-task:` prefix for internal callers, as `queue()` already does for `episode:` and `retake:`.

### F8 — LOW (design or security hygiene)

**`tools/list` ignores scope** (`server.ts:161`). It advertises owner-only tools (`adopt_line_take`) and out-of-scope tools to every scoped agent, which then learns about them only by failing. Filter the list by `principal.scopes`.

**`save_show` sits under `propose` scope** (`server.ts:105`). An agent can directly rewrite a recurring cast's provider, voice and personality. This is not a reviewable proposal. The owner's next generation then uses the agent's cast, and a provider switch can move spending from Fish credits to dollars. Consider moving it under `generate` scope, or turning cast changes into proposals.

### F9 — LOW (usability)

**Dollar retakes show no cost.** For OpenAI or xAI speakers, the retake panel says only "Dollar cost is reserved…". `quoteRetake` returns `credits:0` (`studio/app.ts:467`). There is no estimate and no remaining dollar limit, and exhaustion appears only as an error after submitting. The server-side quote exists, so expose it with a preflight endpoint.

**xAI direction is not checked in the client.** Freeform direction for xAI is rejected only by the server. Offer the supported inline tags as chips instead of a freeform field.

---

## Test and evidence objections (evidence cutoff: 2026-11-17 23:14 CST, single read)

**Read and passed:**
- **Data suite:** 217/2,127 (`.tools/n7-candidate-all-tests.log`).
- **Full Mac suite:** 57 pass, 1 skip.
- **Full iPhone regression:** completed after the gate was created: 25+3+6+5+3+9+6 = 57 pass, 0 fail, 1 macOS-only skip. It ran on manifest `047e887…`, whose native code is identical. This is valid evidence for native code. It is not the strict run.
- **Separate-workspace Mac build:** completed. 60 studio files matched `bd6afd…`.
- **Mac agent fixture on the packaging manifest:** passed.
- **Mac model fixture on the packaging manifest:** passed.
- **Container smoke:** passed, with networking off.

**Still pending at cutoff (not counted as green):**
- Strict iPhone verification on `bd6afd…`. Started at 23:08, with an expected runtime of about 993 s.
- iPhone model fixture and external-agent fixture on the current manifest.
- The four Send / lost-reply fixtures.
- The expanded software-keyboard check.
- Deployment and AppDrop build 10.

The old strict run that refused the obsolete manifest is a correct provenance refusal, not a failure.

**Gaps in the tests and evidence:**
- No test covers lease expiry with no rival (F1). Only rival handoff is tested.
- No test covers assistant refusal, no-op or unknown-clip classification (F3). The existing test covers only `status:'incomplete'`.
- No test shows that an authorized proposal can be withdrawn, voided when rules are disabled, or expired when stale (F2).
- No test or flow settles a charge outside unit tests (F4).
- The `navigation-n7-provider-ios.png` capture is not valid layout evidence:
  - The KeyboardDone row floats mid-screen above a minimized simulator keyboard.
  - The title is truncated.
  - Blurred content shows under the bar.

  Until the expanded keyboard check runs, do not use this capture as keyboard or layout evidence.
- The receipt fixture shows `requestId:` empty. That is fine for a mock, but the UI should hide empty fields (see the design notes below).
- All provider evidence uses simulated or injected transports. This is stated correctly, and nothing claims live quality.

---

## Design feedback (from the native captures and the contract)

**What works well:**
- **Proposal comparison is the strongest new surface.** It offers A/B for the whole window and for each changed passage, plays the same moment on both sides, uses one bottom transport, and parks the episode. On Mac it sits in the score/detail split, which reads as an editor, not a form.
- **The Agent workspace copy is honest.** "An extra pair of ears", "edit planner", and the reserved cost shown on each task.

**What still feels like template forms rather than audio editing:**

1. **Proposal changes.**
   - "Volume → 40%" lacks the from-value and the dB change. Show "100% → 40% (−8 dB)", and draw the before/after envelopes, which currently show only source peaks.
   - On iPhone, Accept/Reject sit below the fold.
   - "Return to episode" appears twice, in the body and in the transport.
2. **Model controls.**
   - The `navigation-n7-model-*` captures render raw schema keys ("temperature", "format", "normalize") and a JSON textarea for `references`.
   - Plumbing fields (format, normalize) are presented as performance controls. Reference audio is N9 voice-cloning territory.
   - These controls belong at the passage, as performance moves with audition: "warmer", "slower", or provider tags as chips, each producing a take for A/B. They currently sit in a cast editor.
   - Voice IDs are typed by hand, with no voice browser or sample for OpenAI or xAI.
3. **Provider receipt.** It is a raw dump: "provider: openai status: 200 requestId:", a raw UUID, and dollars to 6 decimals. Render a human receipt instead: provider, model, when, cost reserved or settled, and what it produced. Keep the raw identifiers behind a disclosure.
4. **Settings and approval forms.** Six-decimal dollar fields ("1.000000") and free-text numeric fields. Use a currency field, steppers or segmented choices, and show an example of what would qualify.
5. **Auto-apply visibility.** Grants only apply while the Agent screen is open and paused. Add an inline banner such as "1 approved edit waiting — apply now / decline" that also works from the episode. That pairs with F2.
6. **"Share state & check proposals".** One button both publishes and fetches. Consider "Check proposals" and say that sharing happens automatically.

---

## Deferred roadmap (authorized scope, not N7 defects)

- **N8:** actual cloud/offline project and audio sync, cross-device heads, conflict audition that keeps both branches, and reconciling authorization and decisions across devices. A shared context is a historical receipt, not the current head.
  - **Note:** the kernel accepts a proposal only on its exact base. Rebasing or merging proposals onto newer edits is a natural N8 item. Until then, any local edit makes outstanding proposals stale.
- **N9:** pronunciation research and memory, music beds, rendered or perceptual quality checks, long-input transcription (the 25 MB upload bound), capability-led voice cloning, cache policy, long-form performance (about 4 s to settle a structural edit at 1,950 clips).
- **Not claimed:** live provider quality, physical-iPhone or acoustic latency.
- **F4** may be moved into N8/N9 if the roadmap and UI say so explicitly. Today the UI implies reconciliation exists.

## Source integrity (end)

Final re-verification ran after this report was written: all 181 manifest hashes still match `bd6afd…`. No index or commit changes were made. Only this file was written in the checkout. The probes live in `/tmp/opus-n7-probe`.
