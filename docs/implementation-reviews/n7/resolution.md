# N7 review resolutions

All three cumulative reviews are complete: `astra.md`, `opus.md`, and `fable.md`.
The parent applied the corrections directly after the immutable review finished.
No additional delegate was started for these fixes. The reviewed `bd6afd…de93`
manifest remains historical; `.tools/n7-release-source.json` identifies the corrected
candidate. The final evidence and exact provenance are recorded in `release-gate.md`.

## Correctness and owner control

- Astra A1 / Opus F6: xAI raw audio and OpenAI PCM survive until fenced journal
  completion. Each normalization uses a unique staging file; the task's captured worker
  generation controls final publication. Cleanup follows durable completion. Permanent
  crash-before-commit tests recover both actual runners without another provider call.
- Astra A2: whole-original/whole-proposed comparison spans the union of both timelines,
  including distant moves and long tails. A native seek slider reaches any destination;
  A/B within the same scope retains position. Local comparisons remain limited to a
  useful 20-second moment. Both comparisons leave the document unchanged.
- Astra A3: Request again creates a new, explicitly authorized task only after safe
  cancellation, definite rejection, or a completed text reply. Its attempt identity is
  saved before networking and reused after a lost reply. Uncertain work never resubmits.
  Linked voice-generation retries retain the old attempt and preserve newer choices.
- Opus F1: the sole worker can acquire a new generation after sleep, a stalled clock or
  an abandoned future lease. Old adapters remain pinned to their original generation;
  they cannot publish through the new owner. Fish uses the same fencing. Shutdown
  tolerates an expired lease. Tests cover recovery, late old results and no replay.
- Opus F2 / Fable A3: owners can decline an unused authorization, including a stale
  proposal. Changing show rules revokes unused grants; accepted receipts remain valid
  for lost-acknowledgement recovery. Local acceptance and audio parking share the final
  project lock. The episode has a visible waiting-edit entry with compare/decline/apply.
- Opus F3 / Fable A2: complete refusals, no-op plans and invalid plans are completed
  assistant replies with retained usage/receipt and a useful explanation. They make no
  proposal and are never mislabeled as uncertain submissions. Explicit Request again
  can ask anew; an ordinary idempotent retry still reopens its existing result.
- Opus F4 / Fable A1: budget totals distinguish recorded charges from reservations.
  An owner can reconcile a retained task against provider billing history using the
  actual charge and a reference. This is immutable and idempotent, releases unused
  reservation, and changes neither execution outcome nor retry eligibility. Agents
  cannot record charges. Global Background work reaches unfinished episodes without
  switching the current audio project; downloaded summaries and receipts work offline.

## Permissions, packaging and presentation

- Fable A4: all 125 private package tarball URLs now use the public npm registry with
  identical package versions and integrity hashes. A clean Linux production install
  with the frozen lockfile passed. The fingerprint check rejects non-public tarball
  hosts without printing sensitive URLs.
- Opus F5: rules describe their supported deterministic pass/fail checks; the ineffective
  percentage field is removed. Creative, content, timing and overlapping edits still
  require review. This is not a perceptual-confidence claim.
- Opus F7–F9 / Fable risks: assistant request keys have a reserved namespace; tool lists
  respect the caller's scopes; changing a show's cast requires generation scope;
  accepted cloud takes refresh the agent context. OpenAI/Grok retakes show a conservative
  dollar estimate and the last downloaded available budget before requesting work.
- Native receipts put the answer/transcript first, hide technical IDs in Request details,
  and expose billing entry only when requested. Gain proposals show the original and new
  volume plus dB change. The duplicated focused cast-test file was removed; the main
  native workflow remains. The two strict findings from unsupported text styles were
  removed. New captures must replace the historical iPhone screenshots.

## Evidence and disclosed limits

Corrected data suite: **228 pass, zero fail, 2,242 assertions**
(`.tools/n7-resolved-all-tests.log`). Contract compilation and TypeScript pass; the only
contract note is the established platform-accent note. Full native acceptance passes **57 workflows / zero failures / one platform skip on
each host**. Strict verification and corrected phone fixtures are still running.

The first corrected Mac owner fixture passed native cancellation, explicit retry after
lost response, exactly one mocked call, completed no-op reply, verified billing, offline
receipt reopening and unchanged current project. Two earlier agent-fixture attempts failed an array-index assertion after a second
proposal was added. The fixture now checks the exact proposal ID; the corrected full
Mac external-MCP/A-B/accept/lost-ack/Undo/Redo/assistant workflow passes. Those failed
assertion runs are not counted as successful acceptance evidence.

Provider calls in repeated checks are mocked. No real account key, provider request or
credit spend is used. Fish is disconnected; live model quality is unverified. Unknown
billing remains reserved until the owner supplies evidence; the app does not invent an
actual charge. A USD worker processes one task at a time, with bounded transport
sessions; higher throughput belongs to production performance work. The in-app assistant
is an existing-audio edit planner. Research/music/evaluation expansion follows in N9.

Still required: current full native/strict results, corrected focused fixtures on both
hosts, four Send/recovery variants, expanded keyboard inspection, current captures,
separate-workspace build, current container/deployment smoke and AppDrop build 10.
N8 durable project/audio sync and N9 production quality remain authorized next work.

## Packaging follow-up

The first current deployment was rejected before replacement: Coolify base64-wraps its
inline Dockerfile in a shell argument, and the expanded source bundle exceeded Linux's
per-argument limit. The running N6 service remained in place. The corrected helper
builds local modules with the pinned Bun, keeps packages external under the public
frozen lockfile, compresses the artifact and splits payload lines below Docker's own
scanner limit. It refuses oversized deployment arguments locally. The actual resulting
image builds, starts with network disabled, reports zero budgets/no keys/no tasks, and
shuts down with exit zero. `n7-release-source.json` differs from `n7-resolved2-source.json`
only in this packaging helper; all service, native and dependency hashes are identical.
Native evidence on the previous manifest therefore checks exactly the same app code.

Current service deployment `mrcgeoppidbpxjzqpiskodue` finished successfully. The read-only
HTTPS/modern-MCP smoke passes against `audio.j1philli.gg`: 28 tools, protocol
2026-07-28, nonce browser session, both dollar budgets zero, no provider keys, zero
jobs or reservations, and unchanged state after capability discovery. Fish remains
disconnected. The smoke makes no real provider request. An earlier smoke ran before
the rollout finished and correctly saw the old N6 endpoint's 404; it is superseded by
`.tools/n7-hosted-smoke.json`.

## Final cross-episode cache correction

A final parent pass found that episode-keyed policy caches could retain an old grant
after show rules were disabled through a sibling episode. Rules now publish atomically
under the project lock into a shared service/show cache. Every episode pointer reads its
latest revision; late old replies cannot re-enable rules. Application rechecks those rules
under its final project lock, and the mailbox checks that the exact unused grant still
exists. Tests cover sibling-episode invalidation, stale responses, service/show isolation,
missing shared files and replaced/revoked grants; accepted history receipts still replay.
Final data checks: 231/2,298, types clean. Both focused native approval workflows and the
separate-workspace build pass on this final source. No contract/style/Swift change was
needed, and the deployed server artifact is unchanged. See the release gate for baseline
versus final-delta provenance.
