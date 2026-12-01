# N7 cumulative review — Fable

Reviewer: Claude Fable 5.1, independent review sub-agent. Scope: the whole Audio Studio
project at the N7 candidate (N6 staged baseline plus all unstaged/new first-party source),
across UI/audio workflow, data/history, Swift audio, service/providers, MCP/auth,
budget/recovery, tests, packaging and deployment. Peer N7 reports were not read.

## Method and provenance

- Frozen manifest verified at start (23:00 CST) and end (23:19 CST):
  `.tools/n7-packaging-source.json` and `docs/implementation-reviews/n7/source.json` both
  `bd6afd048cc8b8c01ace12c93037ec92d144cc093155f6fc8bcdcd8d9b68de93`, 181 files.
  No commits, index changes, production/test/vendor writes, native drives, builds,
  deployments, provider calls or secret reads were made. Only this file was written.
- Every N7 service, provider, studio and contract change was read from source, not from
  resolution prose: `service/agents.ts`, `agent-tokens.ts`, `approval.ts`, `server.ts`,
  `worker.ts`, `store.ts`, `production.ts`, `takes.ts`, all of `service/providers/*.ts`,
  `studio/proposals.ts`, `proposal-mailbox.ts`, `approval-cache.ts`, `assistant-inbox.ts`,
  `model-controls.ts`, `provider-tasks.ts`, `provider-budget.ts`, `episode-project.ts`,
  the `studio/app.ts`, `model.ts`, `production.ts`, `script.ts`, `takes.ts`,
  `document-codec.ts`, `navigation.ts` diffs, the full `studio/app.contract` diff (1,169
  diff lines), `app.test.contract`, `tools/provider-cast.test.contract`, the three new native
  fixtures, `Dockerfile`, `tools/coolify_bundle.py`, `package.json`, `bun.lock`, and the
  unchanged Swift modules (`StudioAudio.swift`, `LiveAudio.swift`) for cumulative context.
- All 14 `navigation-n7-*` PNGs were inspected, plus the existing workflow captures.
- One isolated, read-only probe was run with the pinned Bun against a temp data directory
  and a mocked provider transport (`/tmp/n7-fable-probe/probe.ts`; no repo writes, no
  network). Its results are quoted below where a finding is marked **reproduced**.
- Evidence cutoff taken once at **23:17 CST**; nothing was polled afterwards.

## Verdict

**Not ready to close N7; ready to resolve.** The N7 architecture is sound and matches the
roadmap: immutable contexts, source/revision/hash-qualified proposals, a trusted-adapter
reservation ledger, fenced single-owner workers, encrypted keys, scoped opaque agent
credentials, two-phase automatic approval with narrow deterministic checks, and native
receipt/proposal screens that reuse the N6 episode hierarchy and audio owner. The data
suite (217/2,127), both full native suites (57 pass + 1 platform skip each, read at
cutoff), container smoke, and the separate-workspace Mac build on the packaging manifest
are green. Strict iPhone on the packaging manifest was still running at cutoff and is
**not** counted.

Four confirmed defects need fixing before closure, in my order of importance:

1. Provider budgets are consumed permanently by reservations because nothing in the
   product can ever reconcile a charge (`settle` has no caller). (High)
2. A definite, completed assistant response that yields a refusal or a no-op plan is
   recorded as an *uncertain submission* needing review, keeps its full reservation, and
   the same prompt can never be re-asked on that state. (Medium, reproduced)
3. An owner has no way to decline a proposal once a policy grant exists, and disabling the
   rules does not revoke issued grants. The only exit is to let it apply and Undo. (Medium,
   reproduced; documented in UI text but still an owner-control gap)
4. `bun.lock` pins 125 packages to a private registry proxy URL that embeds a per-user
   path token; the production `Dockerfile` installs with `--frozen-lockfile` from it.
   (High for deployment reproducibility and secret hygiene; cumulative since N6)

The rest are inferred risks, evidence objections (mostly honest pending work), and design
feedback. Nothing I found undermines current edits or source identity.

---

## A. Confirmed or reproduced defects

### A1. Provider reservations can never be reconciled; budgets are consumed forever — High

- **Where:** `service/providers/journal.ts:38` (`used()` sums `COALESCE(charged,reserved)`),
  `journal.ts:100` (`settle`), `journal.ts:111` (`complete` keeps the reservation);
  `service/server.ts` exposes no settlement route; `grep -rn "settle(" service studio`
  finds only the definition. `studio/app.contract:3248` tells the owner "Pending or
  uncertain requests retain their reservation until billing is reconciled."
- **Reproduction:** probe queued one mocked assistant request against a $1.00 cap. After
  completion `used('openai')` = 73,964 µUSD, `charged` = null. There is no API, MCP tool,
  REST route or native action that calls `settle`, so `used` never decreases. The Mac
  assistant capture shows the same: `$0.074044 reserved` for a two-line episode.
- **Impact:** every assistant, transcription or synthesis task permanently removes its
  conservative ceiling from the cap, not its actual cost. A $1 limit is exhausted by ~13
  short assistant prompts; a 2 MB context quote is ~$8+ per prompt. "Separate budgets"
  degrade into a one-way counter that the owner can only work around by raising the cap,
  which the UI explicitly says is the authorization lever. Completed tasks are also
  indistinguishable from uncertain ones in budget terms.
- **Fix:** (a) settle completed tasks from the retained provider usage where it is already
  captured: `assistant.ts:31` keeps `body.usage`, Realtime keeps `response.usage`
  (`realtime-speech.ts`), xAI speech cost is deterministic from characters; call
  `journal.settle(id, charged)` inside the same owned transaction as `complete`.
  (b) Add an owner-only REST route and native action on the Provider receipt screen to
  reconcile a task (`settle` with an explicit amount, or "release at quoted amount") for
  uncertain tasks the owner has checked in the provider dashboard. (c) Show `charged` vs
  `reserved` separately in the Providers screen so the owner can see what is recoverable.

### A2. Definite assistant refusal / no-op plan recorded as an uncertain submission — Medium (reproduced)

- **Where:** `service/providers/assistant.ts:31-34`. After `checkpoint(receipt)` with the
  provider's `responseId`, `assistantPlan` throws on refusal (`assistant-plan.ts:19`) and
  `agents.propose` throws on a no-op plan (`agents.ts:51` → `proposals.ts:42`). Both land in
  the blanket `catch` at `assistant.ts:34`, which returns `kind:'uncertain'` with the
  reason "The assistant was submitted, but a complete validated result was not retained."
  `providers/assistant.test.ts:24-28` encodes this as intended, so the test suite will not
  catch it.
- **Reproduction:** probe transport returned a complete `status:'completed'` Responses
  envelope with `operations:[{kind:'gain',clip:'1',gain:1}]` (no change). Result:
  `status:'needs_review'`, reason as above, `reserved:73964, charged:null`, receipt retained
  with `responseId:'resp-probe'`. Re-queuing the same prompt on the same context returned
  the same task id (`replaySameTask:true`), so the owner cannot ask again without changing
  the prompt text or the episode state.
- **Impact:** the native inbox shows "The request outcome is uncertain… it will not be
  submitted again automatically" for what was a definite, billed, complete answer. The user
  learns nothing about why ("declined", "no change needed"), the message text the model
  returned is discarded, and the reservation is held under A1. This also mislabels the
  honest "I need clarification" case when the model returns an empty operation list with a
  question: that path works (`proposal:null`), but a model that answers with a question *and*
  a trivial no-op operation is treated as an uncertain network outcome.
- **Fix:** narrow the catch in `runAssistant`: once a parsed envelope with
  `status:'completed'` and a `responseId` exists, treat refusal and no-op/invalid-plan as
  `kind:'completed'` with `artifact:{type:'assistant', message, proposalId:null}` carrying
  the refusal/no-op reason (or a distinct `classification`), reserving `uncertain` for
  transport/retention failures. Add a test that a refusal and a no-op plan complete
  without a proposal and surface their message.

### A3. Authorized grants cannot be declined and survive rule changes — Medium (reproduced)

- **Where:** `service/agents.ts:61` refuses `rejected` once `readAuthorization` returns a
  grant; `studio/proposal-mailbox.ts:37` refuses a local rejection when `remote !==
  'pending'`; `studio/app.contract:2729` shows Accept/Reject only for `pending`;
  `service/approval.ts:22` returns an existing grant regardless of later rule changes and
  `approval.ts:29` `authorize` validates the grant only against its own stored
  `policyRevision`; the native cached path (`studio/app.ts:373` `applyAutomaticProposal`)
  never re-reads the policy. `app.contract:2928` discloses this.
- **Reproduction:** probe granted a gain-only proposal under enabled rules, then
  `decide(rejected)` threw "This edit is already authorized. Once applied, it can be undone
  from history." After `approval.update(enabled:false)`, `authorize(grant)` still passed
  and `proposal.status` stayed `authorized`.
- **Impact:** the owner who sees "Approved under your rules. It will finish applying when
  you return to the agent workspace paused" has no button to stop it, and turning the rules
  off does not stop it either. The only control is to never return to the agent screen
  paused, or to let it apply and Undo. The roadmap's "user-selected auto-approval
  thresholds" implies the owner stays in control until application.
- **Fix:** allow an explicit owner rejection of an `authorized` proposal both locally and on
  the service (record a `grant_declined` activity event and clear
  `approval-pending:<id>`), and have `refreshAgentInbox` drop a cached `authorized` state
  when the current policy revision differs from `authorization.policyRevision` and the
  rules are disabled. Keep "rules govern new grants" for threshold tweaks if desired, but
  "disabled" should revoke.

### A4. `bun.lock` pins packages to a private npm proxy with an embedded path token — High (cumulative)

- **Where:** `bun.lock:22` onward: 125 entries resolve to
  `https://npmproxy.autoproxxy.com:2443/<token-like path>/…/*.tgz` (96 in the staged N6
  lockfile, 29 more in N7). `Dockerfile:5` runs `bun install --frozen-lockfile --production`.
  `tools/coolify_bundle.py` embeds the lockfile in the deployment Dockerfile.
- **Impact:** the production image build depends on a developer-machine proxy and leaks a
  per-user registry path into the repository, the container, the Coolify bundle and both
  manifests. A build on any other machine (or after the proxy token rotates) fails, and
  `--frozen-lockfile` prevents Bun from re-resolving. The container smoke proves the image
  runs, not that it can be rebuilt elsewhere. N6 build 9 was published this way.
- **Fix:** regenerate the lockfile with the public registry (`bun install` with the proxy
  config removed or `--registry https://registry.npmjs.org`), verify integrity hashes are
  unchanged, and add a check in `tools/source_fingerprint.py`/the packaging gate that
  refuses non-registry tarball URLs. This changes `bun.lock` bytes and therefore the
  manifest; treat it as a packaging-only change like the Dockerfile fix.

### A5. iOS `navigation-n7-provider-ios.png` shows a header string that no longer exists — Low (evidence provenance)

- **Where:** the capture's title reads "Voice & intelligence pro…"; `grep -c 'Voice &
  intelligence'` returns 0 in both the staged and working `studio/app.contract` (current
  heading is "Providers", `app.contract` providers screen). The file is dated 21:02, before
  the 22:50 candidate build; `navigation-n7-proposal-ios.png` and
  `navigation-n7-assistant-ios.png` share that timestamp.
- **Impact:** these three iPhone captures are from an earlier contract revision, as the gate
  already states for the "earlier functionality runs". They must not be used as candidate
  evidence. Not a source defect.
- **Fix:** the pending iPhone external-agent fixture on the packaging manifest will
  regenerate them; confirm the new header text before citing them.

---

## B. Inferred risks (not reproduced; from source reading)

### B1. xAI sink writes the final task WAV without staging — Low

`service/providers/runtime.ts:40` writes `processMedia(raw, wav)` directly to
`<task>.wav`, whereas `providers/recovery.ts:27` stages and renames inside an owned
transaction. A fenced predecessor worker whose lease expired mid-download can still finish
writing `<task>.wav` while a successor runs recovery on the same task. Outcome: the
successor's renamed file could be overwritten by the predecessor's later write; the journal
row is protected but the bytes are not. Stage to `<task>.recovered-<uuid>.wav` and rename
under `owned()` as recovery does.

### B2. Single-task provider loop serializes long Realtime sessions — Medium (performance)

`providers/worker.ts:23-26` runs one task per tick; `openai-speech.ts:23` allows 480 s per
Realtime synthesis. A mixed episode with N OpenAI lines synthesizes strictly sequentially,
and one hung socket blocks every other provider task (transcription, assistant, xAI) for up
to eight minutes. Fine for the two-line fixtures; a 30–60-minute episode is N9 scope, but
the blocking of unrelated short tasks is a present usability issue. Consider per-provider
concurrency of 1 instead of global concurrency of 1.

### B3. Narrow play/apply race in automatic acceptance — Low

`studio/app.ts:383` parks audio inside one `withProject` scope, then
`decideAgentProposal` applies inside a second scope. Between them the user can press Play.
The edit is still validated against the current document (base identity), so no wrong
state is written, but the "paused" guarantee the UI promises is not held across the
boundary. The native fixture only tests the first check. Pass the park ticket into the
second scope and re-check `playing` before `writeDocument`.

### B4. `approvalPolicy.minimumConfidence` percent entry is unbounded client-side — Low

`studio/app.ts:397` accepts any decimal and divides by 100; "150" produces a raw zod error
from the service. Validate 0–100 locally with a human message.

### B5. Propose-scoped agents can rewrite the recurring cast — Low (policy)

`server.ts` maps `save_show` to scope `propose`. An agent that may only propose edits can
change any speaker's provider, voice, language, speed and Fish `options` for future
episodes. That cannot spend money by itself, but it changes which budget later generation
draws from and which voice is used. Consider making `save_show` `owner`, or restricting
`propose` to personality/voice search only.

### B6. Assistant context cost scales with full script text — Low

`assistant-plan.ts` sends every clip's text (up to 2 MB) and `quoteAssistant` reserves
bytes × $4/M plus output. With A1 unresolved this becomes expensive quickly on long
episodes. Send clip ids/speakers/timing and only the text of clips in the user's focus or
named in the prompt, or add a bounded excerpt.

### B7. `initialAgentContext` is created once and never refreshed — Low

`server.ts` `initialAgentContext` only publishes a `cloud-generation` context when the
episode has none. After a cloud take adoption changes `audioRevision`, external agents
listing contexts still see only the original unless a native client shares. Agents that
work "with apps closed" (roadmap N7/N8) then propose against stale audio. Publish a new
initial context per `audioRevision` when none exists for it.

### B8. `repair_job_audio` on a USD job gives a Fish-oriented message — Low

`service/worker.ts` `repairRetainedDownload` handles provider-linked jobs only when the WAV
already exists; otherwise it reports "no recoverable provider address" and points to Fish
history. Route provider-linked jobs to `/v1/provider-tasks/:id/recover` semantics or say
so.

---

## C. Test and evidence objections

- **Pending at cutoff (do not count):** strict iPhone verify on the packaging manifest
  (`.tools/n7-packaging-verify-ios.*`, started 23:08, ~993 s expected); current iPhone
  external-agent/model fixtures on the packaging manifest; the four Send/lost-reply fixtures;
  deployment smoke; AppDrop build 10. The old queued strict run correctly refused the
  obsolete manifest (`n7-candidate-verify-ios.log`: "Frozen source changed: Dockerfile,
  tools/coolify_bundle.py"); that refusal is honest and not a pass.
- **Read and green at cutoff:** data suite 217/2,127 (`n7-candidate-all-tests.log`), types
  clean, Mac full 57 pass + 1 skip (`n7-candidate-all-mac.log`), iPhone full 57 pass + 1
  skip (`n7-candidate-all-ios.log`, all seven summaries present), container smoke JSON,
  separate-workspace Mac build with source SHA `bd6afd…` and 60 matching studio files
  (`n7-packaging-repro-mac.log`), Mac auto/policy/task/model/agent fixtures at 22:51–23:08.
- **Stale captures:** `navigation-n7-{proposal,assistant,provider}-ios.png` (21:01–21:02)
  predate the candidate and show a removed header string (A5).
- **Test gap, A2:** `providers/assistant.test.ts` asserts that a refusal becomes `uncertain`;
  it should assert the opposite after the fix. There is no test for a no-op plan from the
  assistant.
- **Test gap, A1:** no test exercises settlement end to end; `journal.test.ts` tests `settle`
  in isolation only, which is why the missing caller went unnoticed.
- **Test gap, A3:** `native-approval.test.ts` and `approval.test.ts` cover "rules changed
  cannot grant" but not "rules disabled after grant" or owner decline of an authorized
  proposal.
- **Test gap, B3:** the native auto fixture checks "playback blocks" only before parking,
  not Play pressed between park and apply.
- **Contract duplication:** `studio/tools/provider-cast.test.contract` duplicates the test
  appended to `studio/app.test.contract` verbatim; one copy should be removed so the counts
  are not inflated.
- **Container smoke proves run, not build portability:** with A4 the Linux ARM64 build is
  only reproducible on machines that reach the same proxy.
- **Simulated limits remain:** no live provider quality, physical-device, or acoustic
  latency evidence exists, as the gate states. The Realtime adapter has never spoken to the
  real endpoint; its event handling is tested against fixtures only.

---

## D. Design and usability feedback (from captures and contract)

**What works well.** The proposal screen is the strongest new surface: label, explanation,
revision/status line, A/B "Hear before / Hear proposed" over the same 20-second window,
per-change "Before/After this change" moments, and Accept/Reject at the bottom, with the
score staying visible on Mac (`navigation-n7-proposal-macos.png`). It is a genuinely
audio-first review, not a form. The provider receipt screen is honest and small. The
agent workspace heading "An extra pair of ears" and the planner copy ("Plans wait for
review… reopens its existing task") set correct expectations: an edit planner for existing
audio, no claim of listening or research. The Approval rules copy accurately describes the
narrow structural-level checks. Model controls come from the live schema with "Model
default" fallbacks per speaker, which is the right shape for provider-led controls.

**Issues.**

1. **Accept-after-A/B friction.** On the proposal screen the per-change "A/B" buttons and
   the whole-proposal A/B produce the same transport state, and the iPhone transport then
   carries four lines of text ("Return to episode · paused", the B label, "Episode parked
   at 0:00.000", "Locate · 0:00 / 0:06 Audition"). Collapse to one audition line plus the
   parked time; the N4/N5 transport already shows this density elsewhere.
2. **No owner control over an authorized edit (A3)**: the "Approved under your rules…"
   footnote reads as a notice, not a choice. Add "Don't apply" next to it.
3. **Budget readout mixes reserved and charged** ("$0.000000 charged or reserved ·
   $1.000000 available"). With A1 the "available" number only ever falls. Show
   "reserved (unreconciled)" and "charged" separately and an action to reconcile.
4. **Approval sheet on Mac** (`navigation-n7-policy-macos.png`): "Save" sits as a small chip
   under the title at the left while "Close" is bottom-right; checkboxes render as radio
   circles. The N6 outline/export sheets have the same chrome, so this is cumulative, but
   Save/Close should sit together in the sheet header on Mac.
5. **Providers screen on iPhone** (stale capture, but the layout is in the contract): with
   the keyboard up the "Key connected / $ available" lines scroll under the header and the
   KeyboardDone bar shows a play glyph beside "Done" on a settings form where playback is
   irrelevant. Consider `stopReady=false`/hidden transport controls on settings screens.
6. **Assistant task cards** show `openai · assistant · completed` and the raw reservation
   to six decimals; prefer "Edit plan ready" with the message first and the money in the
   receipt. Six-decimal dollars everywhere reads like a ledger, not an editor.
7. **Request-key idempotency surfaces as silence**: re-asking the same prompt on the same
   state does nothing visible (A2). Tell the user "This exact request already has a task"
   and open it.
8. **Transcription list** ("Transcribe Maya · 0:06") is a flat button list; once an episode
   has many recordings this needs grouping by passage and a visible "already transcribed"
   state.
9. **Model controls** expose raw keys ("temperature", "normalize", "references") with the
   schema description only when present; acceptable for "Advanced", but keep it collapsed
   by default as it is, and hide `format` (output container is a service concern).
10. **Mac score/detail**: the detail pane holds the agent surfaces well; the library column
    still shows only the current episode and "Prepare episode…" at the bottom, which is
    cumulative N6 feedback, not new.

**Modern, distinctive audio workflow check.** N7 keeps one transport, one audio owner, the
episode hierarchy, native pushes on iPhone and score/detail on Mac. The agent additions do
not regress that. The main risk to "intuitive, innovative editing" is the money and
status vocabulary (reserved/charged/needs_review/uncertain) leaking into the editing
surface; keep it in receipts.

---

## E. Deferred roadmap (not defects in N7)

- **N8** actual cloud/offline project and audio sync, cross-device heads, conflict audition
  with both branches retained; reconciliation of authorization/decision conflicts across
  devices. An accepted shared context is a historical receipt, not a cloud head.
- **N9** pronunciation research/memory/comparison, music discovery and beds, rendered and
  perceptual quality checks, long-input transcription chunking (`transcriptionBytes` caps
  uploads at 25 MiB; longer inputs are refused rather than chunked), capability-led voice
  cloning, cache policy (Last 3/All), payload and long-form performance (B2 belongs partly
  here), 1,950-clip structural settle time.
- Live provider consent/spend and physical-device/acoustic acceptance remain separate from
  simulator and simulated-provider evidence.
- No GA or backward-compatibility work is required; pre-GA migration is out of scope and
  nothing above asks for it.

---

## Summary table

| ID | Severity | Status | Area |
|----|----------|--------|------|
| A1 | High | Confirmed (code + probe) | Budget reconciliation missing |
| A2 | Medium | Reproduced | Assistant refusal/no-op misclassified |
| A3 | Medium | Reproduced | No owner decline of authorized grant |
| A4 | High | Confirmed (cumulative) | Lockfile pinned to private proxy |
| A5 | Low | Confirmed | Stale iPhone captures |
| B1–B8 | Low–Medium | Inferred | Staging, serialization, race, validation, scope |

Hash re-verified at end: `bd6afd048cc8b8c01ace12c93037ec92d144cc093155f6fc8bcdcd8d9b68de93`.
