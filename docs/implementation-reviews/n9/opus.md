# N9 cumulative review — Opus

Reviewer: Opus 5.5 (independent; no other N9 review read).
Scope: full cumulative project on frozen manifest `.tools/n9-review-source.json`.
Fingerprint checked with `tools/source_fingerprint.py` at start (12:03 CST) and at
cutoff (12:08 CST): `a81a7f672eecaf705022e45bf04eed612bb63018e7834ef5670a57dff2f31f28`,
285 first-party files. Both readings match.
Cutoff: 2026-11-18 12:08 CST.

Constraints I followed: I wrote only this report. I edited no source, test, SDK, vendor,
index or git files. I made no builds, provider calls, credential reads or native drives.
I ran small isolated `bun` probes from `/tmp/opus-n9`, importing the frozen modules
read-only. Mac PID 11595 was not touched.

## What I personally checked

- Plans: `docs/N9-PRODUCTION-PLAN.md`, `docs/EXECUTION-ROADMAP.md`, and the current
  top of `docs/implementation-reviews/n9/implementation-status.md`.
- Voice/consent: `service/fish-voice.ts` in full, `service/fish.ts`, the voice MCP and
  REST routes and scope map in `service/server.ts`, `studio/voice-workshop.ts`, and
  `voiceDecision` in `studio/app.ts`.
- Live-schema forms: `studio/model-controls.ts`, `studio/passage-controls.ts`,
  `requestRetakeWork` and `passageControls` in `studio/app.ts`, and `service/takes.ts`.
- Budgets/scopes: `service/providers/journal.ts`, `service/agent-tokens.ts`,
  owner/session auth and the MCP list/call gating in `service/server.ts`.
- Pronunciation: `studio/pronunciation*.ts`, `service/pronunciation-audio.ts`,
  `service/providers/pronunciation-research.ts`, `service/public-audio.ts` and
  `service/public-upload.ts` (SSRF/DNS pinning).
- Music/mix: `studio/music.ts`, `studio/mix-controls.ts`, `studio/mix-preview.ts`,
  `renderSpec`/`splitClip`/`editTiming` in `studio/model.ts`, the export credit path in
  `studio/app.ts`, and the native envelope in `AudioEngine.swift` lines 150–215.
- Retention/cache: `studio/retention.ts`, the `pruneTakeDownloads` call site,
  `AudioCache.swift` (render/normalized budget, export copies, `mediaStatus`).
- Playback: `studio/playback-index.ts`, its test, and its consumer in `workspace.ts`
  and `app.contract:925,2049`.
- History: `studio/sync-history.ts` (`heardDocument`, branch import) and the head of
  `studio/document-codec.ts`.
- Logs, read once at cutoff: data/types logs, the Mac real-hour log, Mac small/large
  timing results, the iPhone quality retry, iPhone large timing, and the
  `.tools/n9-finish-frozen.sh` sequence.

I did not read every line of `studio/app.contract` (350 KB) or `studio/app.ts`.
Contract/UI coverage was targeted at the passage-controls, Quality and playback
bindings. Treat design remarks on other screens as unexamined.

## Findings

Severities: High means a wrong result or safety/consent breach in a core flow. Medium means a
visible functional defect or a gap against an explicit plan gate. Low means a narrow edge
case, a misleading message or a hardening issue.

### M1 — Medium (confirmed by probe): Last 3 retention counts referenced and adopted takes, so unreferenced alternatives get deleted

- File: `studio/retention.ts:6` (`const recent=…slice(0,keep||downloaded.length)` inside `candidateRetention`).
- Trigger: a passage has six downloaded takes. The three newest are adopted or referenced
  by history, notes or the current edit. The three older ones are unreferenced alternatives
  more than 24 hours old.
- Impact: `recent` holds the three newest takes no matter whether they are protected. All
  three unreferenced alternatives become eligible, so the passage keeps **zero**
  unreferenced alternatives. The plan says "Default Last 3 counts unreferenced generated
  alternatives per passage". Users who adopt and iterate, which is the normal workflow,
  lose exactly the alternatives Last 3 promises to keep.
- Evidence: `/tmp/opus-n9/ret.ts` ran `candidateRetention(cache,3,protected={t4,t5,t6},…)`
  and printed `deleted [t1,t2,t3] protected 3`. The existing tests pass because their
  fourth alternative is the only unreferenced one.
- Minimal fix: compute `recent` only from downloaded takes that are not
  original, adopted, in `protectedPaths` or `created<=0`. Then guard the newest `keep` of
  those. Add a test where the newest N are referenced.

### M2 — Medium (confirmed by probe): Splitting a faded music bed copies both fades to each half, which cuts the bed to silence at the split

- File: `studio/model.ts:111-112` (`splitClip` spreads `...s`, including `mix`, into both
  halves). Envelope span comes from `studio/mix-controls.ts` `segmentMix`.
- Trigger: a 120 s music bed with `fadeIn:3, fadeOut:3`. Split it at 60 s, for example to
  move or trim one part.
- Impact: the first half fades out over 57–60 s and the second half fades in over
  60–63 s. Playback and WAV/MP3 export get a V-shaped dropout to 0 gain at the split. Native
  playback matches this because the engine applies the same `span/offset` envelope
  (`AudioEngine.swift:202-203`). This breaks the plan gate "source and attribution survive
  … trim, fades, history … export" for one of the most common edits.
- Evidence: `/tmp/opus-n9/split.ts` shows both halves with `{"fadeIn":3,"fadeOut":3}` and
  gain 0.167 at ±0.5 s from the split. Without the split, gain there is 1.0.
- Minimal fix: on split, keep `fadeIn` only on the left half and `fadeOut` only on the right
  half, and keep `duck` on both. Alternatively, carry an `offset/span` relative to the
  original clip. Add a split-then-render envelope test.

### M3 — Medium (privacy/consent): A generate-scoped agent can upload any verified recording to Fish without owner approval

- Files: `service/fish-voice.ts:18` (`prepareReference` inserts the upload row directly as
  `queued`). `service/server.ts:116` maps `prepare_fish_voice_reference:'generate'`, and
  its handler calls `voices.tick` straight away.
- Trigger: an external MCP agent with `generate` scope calls
  `prepare_fish_voice_reference` with the hash of any ready blob in the audio store. That
  could be an imported interview, an original recording or a third party's voice. Hashes
  are visible in the episode contexts that `read` scope exposes.
- Impact: the worker calls `get_upload_url` and PUTs the full WAV to Fish storage. No
  owner consent row exists, and the owner never sees the upload before it happens. Owner
  approval (`approve`, `kind==='voice'` only) applies only to the later clone step. By
  then the voice biometric data has already left the device/service. This conflicts with
  "Store the owner's consent/reference identity" and with the consent-first wording of
  the MCP tool descriptions.
- Minimal fix: insert upload rows as `draft`, require owner approval (speaker + rights)
  before `queued`, or make the tool `owner` scope. The in-app upload path can keep its
  one-tap flow by approving in the same owner request.

### M4 — Medium (evidence/test defect, blocks acceptance): The frozen iPhone large structural timing driver fails

- File: `tools/native_structural_stress.ts:32` (`if(platform==='ios')ops.push('back',…)`
  after `tap remove-clip`).
- Evidence: `.tools/n9-review-large-ios.result.json` contains errors `native drive exit
  1`, `wrong final state or clip count`, `removed clip remains`, `incomplete edit timing`,
  `unexpected navigation stack depth` and `wrong undo or redo revision`. Only edit 1 has
  timing: depth 4, published at 343 ms, settled at 3,451 ms. In
  `n9-review-large-ios.stderr`, op 26/416 fails because `tap workspace-menu` finds only
  library/show targets.
- Inference: the app now returns to the score after a phone passage removal
  (`sync.test.contract`: "removing a phone passage returns to the score instead of leaving
  an empty editor"). The driver's extra iOS `back` then pops one level too far. This looks
  like a driver assumption, not an app defect. I did not confirm it with a native drive.
- Also: the result reports `medianSettledMs: 0` even though it failed. Line 52 fills
  missing values with `?? 0`, so a failed run shows an optimistic median.
- Minimal fix: drop the iOS `back`, or make it conditional on the observed stack depth. Compute
  the median only from complete samples, or report it as `null` when timing is incomplete.

### L1 — Low/Medium (mix correctness): Ducking ignores mute, solo and zero gain

- Files: `studio/mix-controls.ts:9` (`mergedSpeech(project,solo='')` never uses `solo`,
  `project.muted` or `gain`). Called from `studio/model.ts:137` (`renderSpec`).
- Trigger: mute speaker Eli, or solo the music lane, or set a speech clip's gain to 0.
- Impact: the bed still ducks during silent speech. The result is audible holes in
  soloed previews and in exports of a muted-speaker variant. The visible envelope draft
  (`mix-preview.ts`) shows the same thing, so it stays "deterministic", but it is wrong
  for what the listener hears.
- Fix: filter ranges to speech segments that are audible in this render (not muted, matching
  solo, `gain>0`).

### L2 — Low (lost-reply semantics): Changing retake settings after a lost reply silently drops the earlier pending key

- File: `studio/app.ts:469` (`requestRetakeWork`: a pending entry with different
  text/direction/options is replaced by a new key).
- Trigger: a retake request is accepted by the service but the reply is lost. The user then
  changes the direction or a passage control and taps Retake again.
- Impact: a second paid Fish job is queued. The first one already ran. This is not a
  byte-for-byte duplicate, but the user is never told the earlier request may have been
  accepted. The first take only appears after `refreshTakes`.
- Fix: if `entry.pending` exists, retry its exact key first, or show "a previous request
  may be in progress" with an explicit discard.

### L3 — Low (authority inversion): Only agents can authorize a retake over an uncertain original

- Files: `service/takes.ts:39` requires `confirmUncertain`. It is accepted on the MCP
  `request_line_retake` route (`server.ts:227`), but neither `studio/app.ts` nor
  `app.contract` ever sends it.
- Impact: for a `needs_review` line, the owner app can only show "explicitly set
  confirmUncertain", which the owner cannot do. A `generate` agent can do it. The
  double-charge risk is delegated to agents instead of the owner.
- Fix: add an owner confirmation in the passage UI. Optionally make `confirmUncertain`
  owner-only.

### L4 — Low (misleading message): A failed Fish reference upload says "Resume uses the same slot and bytes"

- File: `service/public-upload.ts:4`. In `fish-voice.ts` `run()`, any upload failure after
  dispatch becomes `needs_review`. No resume path exists, and `cancel` refuses
  `needs_review`.
- Fix: change the text to say that a new reference request is needed. The new request
  costs no credits.

### L5 — Low (verification evidence strength): Verification can bind the clone's own reference recording

- File: `service/fish-voice.ts:19` (`propose` for `verify_voice_clone` checks the parent
  receipt and the voice id, but not the bound reference).
- Trigger: an agent proposes verification bound to the same uploaded reference used for
  the clone. That recording predates Fish's prompt sentence. The owner ticks
  `actualSpeaker`, and `approve` only checks that the prompt text matches.
- Impact: the owner-attestation path can submit a recording that cannot contain the
  prompt sentence. Fish should reject it, so this is not emulation. It is still a weak
  guard against an honest mistake.
- Fix: reject verification references whose hash appears in the parent's `references`, or
  whose upload completed before the parent's result. Show the bound recording next to the
  prompt in the approval sheet.

### L6 — Low (cache budget): Render/normalized cache cannot get back under budget within one day

- File: `AudioCache.swift:43` (`cutoff = now-86400`; only groups older than this are
  candidates).
- Impact: in a single long editing day, repeated renders can push `mixes/` and
  `normalized/` well past the selected 64 MB–4 GB budget. The UI reports `canFree:0`. This is
  safe, but the budget control does not do what its label suggests.
- Fix: allow pruning unprotected groups younger than 24 h when over budget (oldest
  first), or say in the UI that the budget applies only after 24 h.

### L7 — Low (retention reachability bound): Cleanup refuses when any metadata JSON exceeds 8 MB

- File: `studio/retention.ts` `retentionPlan` (`stat.size>8*1024*1024` → throw).
- This fails safe, but a session file for a very long history can permanently disable
  cleanup. The large-timing fixture's 452-state archive was 1.24 MB, so this is a future
  limit, not a current failure. Reaching it is an inference. I measured no session file.

## Items checked and found sound

- Fish verified status: `resultInfo` marks verified only on `verified===true` or
  `verification_status==='verified'`. `verification_required:false` alone stays
  unverified. Required verification forces `false`.
- Consent and replay: `approve` is owner-only in both MCP (`'owner'`, hidden from agent
  `tools/list`) and REST, which rejects agent tokens outside `/mcp`. Dispatched rows
  go `submitting → completed/needs_review`. `recover()` converts `submitting` to
  `needs_review` with no resubmission. A schema-signature change between approval and
  dispatch rejects the operation before submission. Unknown outcomes are never re-queued.
- Live-schema forms: request bodies are validated server-side with Ajv against the live
  schema before every dispatch. URL args are limited to bound verified reference URLs.
- Provider journal: request-key immutability is enforced by digest. The cap check and
  insert run in one `IMMEDIATE` transaction. Settled charges cannot be rewritten.
  Over-quote bills are retained and block further work. Cancellation is allowed only before submission.
- Pronunciation research: cited URLs must appear in the consulted sources, otherwise the whole
  result becomes `invalid-evidence` with no selection. Refusal and no-evidence are terminal.
  Reference-audio download is limited to retained evidence URLs, is DNS-pinned, re-checks
  redirects, and rejects private IPv4/IPv6, NAT64 and mapped addresses.
- Ducking envelope: native (`AudioEngine.swift:204-207`, nearest previous/next merged
  range) and TS `duckGain` (all ranges, min) are equivalent for merged sorted ranges.
  Slice `origin` arithmetic keeps absolute world time.
- Indexed playback: the event/heap construction matches the linear rule in its test,
  including ties at boundaries and fallback to the latest start. Buckets are bounded.
- Export credits include only audible, non-muted, solo-matching assets, deduplicated by catalog id.
- Fresh media checks: `mediaStatus` re-stats every path in one call, rejects symlinks
  and paths outside the app, and keeps no existence cache.

## Design and audio-usability feedback (not defects)

- Structural edit latency: Mac large (1,950 clips, 451 states) has a median settled time
  of 3.43 s and a max of 4.80 s per remove. Mac small (100 clips) has a median of 0.70 s.
  Publication is about 0.35 s, so most of the time is view/resource settlement. For an
  audio editor, 3–5 s after each delete on a long episode feels unresponsive. I recommend an
  optimistic score update before full resource settlement.
- Live-schema forms map `anyOf`/nullable numeric fields, which pydantic/FastMCP schemas commonly
  use, to raw JSON text. A numeric field with range hints would be much easier to use.
- The music bed would benefit from an explicit "split keeps a continuous envelope"
  affordance and a visible envelope line in the score lane, not only in the draft sheet.

## Limitations and future scope (not defects)

- All Fish/OpenAI/xAI behavior I checked is mocked. Live clone quality, Fish actual-speaker
  verification, live billing, physical iPhone and Bluetooth timing are unestablished.
  Local Samantha/Daniel system speech is not human identity evidence.
- Ajv compiles provider-supplied schemas with `strict:false`. Fish is trusted. A
  hostile schema is out of scope.

## Acceptance evidence status at cutoff (read once, not polled)

- Data: 324 pass / 4,705 assertions, 0 fail. Types: `tsc --noEmit` clean.
- Mac full suite (`n9-review-all-mac.log`): last section passing. Mac real-hour session:
  2,099.75 s, 400 clips, 16 distinct recordings and hashes, 92,598,975 measured frames,
  offline, undo/redo, note and playback advanced, zero paid calls.
- Mac small/large structural timing: pass, no errors (numbers above).
- iPhone quality retry (`n9-review-real-hour-ios-quality-retry.log`): **passed**.
  `qualityError ""`, `current true`, `rmsDBFS −22.25`.
- iPhone large structural timing: **failed**. See M4; probably a driver issue.
- Delivery (four Send/lost-reply variants) and strict iPhone verify: **pending**. Their
  logs did not exist at cutoff.
- AppDrop 12, separate-workspace build, container/deployment smoke: pending acceptance work.

## Summary

There are no High findings. Four Medium items:

1. Last 3 retention under-retains unreferenced alternatives (M1, confirmed by probe).
2. Split doubles music fades and leaves a dropout at the split (M2, confirmed by probe).
3. Agents can upload recordings to Fish without owner consent (M3).
4. The frozen iPhone large-timing driver fails, probably from a stale `back` step (M4,
   evidence defect).

Seven Low items: L1–L7.
