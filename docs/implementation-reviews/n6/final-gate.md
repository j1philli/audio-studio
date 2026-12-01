# N6 final correction candidate — gate pending

Frozen manifest: `.tools/n6-final-source.json`, 111 first-party files. Exact manifest
SHA-256: `72eb547ccd231d023e8c79ba559acb1938ba51f82709ae188acd27243677e079`.
Native launcher verifies the manifest before build/test/drive commands.
Historical manifests and reports remain unchanged. N5 is staged; unstaged/new files
are N6. Pre-GA compatibility is not a requirement. No vendor/SDK changes or feedback.

## Completed on this freeze

- Data: `.tools/n6-finalized-data.log`: 122 tests, 1,324 assertions, zero failures.
- TypeScript clean: `.tools/n6-finalized-types.log`.
- Full Mac: `.tools/n6-final-frozen-all-mac.log`, exit 0, 51 passed and one iPhone-only skip.
- Full iPhone functional suite: `.tools/n6-final-frozen-all-ios.log`, 52 passed, zero failures.
- Mac native Send: `.tools/n6-final-send-mac.log`, 1 passed, zero failures.
- Rapid typing plus sustained edits: `.tools/n6-final-typing-{mac,ios}.log`. Each host
  retained 585 states after 84 actual edits; final direction/comment text, take, gain,
  position and undo/redo checked. Synthetic repeated bundled source, no provider calls.
- Scripted PCM/ownership probes: `.tools/n6-reviewed-audio-checks.log`, 30 checks.
  These are not acoustic latency or hardware listening evidence.

## In progress / required before closing

- Strict iPhone visual/accessibility/relaunch verification. A started run is not a green run.
- Native Send and lost-response reconciliation on both final hosts.
- Current iPhone captures for waveform/takes/notes and layout.
  Mac captures are complete: `navigation-n6-final-{takes,history,note,arrange}-mac.png`
  and `navigation-n6-final-hour-{history,whole}-mac.png`. Their driver logs are
  `.tools/n6-final-{captures,hour-captures,note-arrange}-mac.log`. Explicit changed
  Speaker 2 is first in both hour-history modes; focus caret is visible.
  Hour fixture: 600 original passages, 501 history states plus 50 imported lanes,
  repeated bundled recording; not independently generated speakers.
- Separate-workspace own-source build, reviewed service deployment smoke and new AppDrop trial.
- All three independent cumulative final rechecks and implemented-scope resolutions.

## Corrections since the second review freeze

See `recheck-resolution-in-progress.md`. Structural history deltas include splices;
all successful saves reinstall lazy state layouts; digest collisions compare full
entries. Whole revision Before/After uses union duration; explicit changed clip IDs
prioritize edited lanes, and a focus caret remains visible at hour scale. Native
recording downloads stream to validated staging files; completed raw service audio
can be reprocessed without another provider call or download. Direction/comment
editing reuses immutable waveform geometry while retaining per-keystroke durability.
Draft forms have explicit initialized owners and source-qualified callbacks.

No Fish/OpenAI/xAI credits have been spent. N7–N9 remain future scope, not completed.

## Independent final review received

Astra: `astra-final.md`, no new reproducible P1/P2 implementation defect.
Its independent full data run was 121 passes and one five-second codec timeout under
concurrent build load; targeted codec rerun 8/8 passed, types clean. Preserve that
failed run as evidence; this is not a corruption finding or a responsiveness SLA.
The iPhone typing transcript hit a temporary 20-second request-drain bound before
settling with correct persisted text. Do not describe the stress result as zero wait.
Fable and Opus final reviews remain running; no gate closure is claimed.

## Additional completed final evidence

- Mac lost-response recovery: `.tools/n6-final-recovery-mac.log`, 1/1 passed,
  same frozen manifest. Local fake service deliberately stores delivery then returns
  503; Resolve recovers the receipt without a duplicate accepted delivery.
- Separate-workspace native build: `.tools/n6-final-repro-mac.log`, exit 0, complete
  signed development app at `/private/tmp/audio-studio-n6-final-repro/studio/target/clients/38942cd62415869aa2516e15/com.audiostudio.trial/macos/Audio Studio.app`.
  All copied studio source entries match this freeze. Separate generated workspace
  and target directory; 583 previously compiled registry units were reused. This
  is not an empty-machine dependency bootstrap or distribution upload.

## All final reviews received and read

Astra, Opus and Fable final reports and completion messages have been read in full.
All 111 source hashes stayed frozen through each review. No new P1 defect.
Opus requests final-source structural-edit latency evidence on both hosts: a scratch
driver now seeds 450 splits (1,950 clips /451 states), removes 20 addressed middle
clips, observes atomic project publication and full resource settlement with real
wall-clock timestamps, then verifies undo/redo and persisted state/counts. Mac is
running; iPhone follows the strict verifier. This does not modify shipping source.

Fable's two P2 hardening recommendations are explicitly non-blocking in its verdict:
(1) timing rounding margin, with no reproduced rejected valid archive; (2) recovery
from a complete-looking corrupt provider artifact without re-submitting paid work.
They are queued for N7's model/provider work, with regressions, before live acceptance.
The three-seed randomized codec probe (400 operations per seed) round-trips exactly.
Do not claim the theoretical timing concern is a reproduced corruption.

Opus's pairing-token-rotation concern is not currently reachable without a service
restart: the pairing token is captured once at createService, and sessions are in
memory, so the required restart clears them. An explicit logout remains useful N7
connection-management work. Ownerless normalization is pre-GA legacy behavior and
not a compatibility gate. Per-keystroke native save backlog and incremental history
saving remain performance follow-ups; this gate must disclose measured latency.

## Reviewed service deployment completed

Coolify deployment `ylo7bnzazcyeb44hsbsfls25` finished for
`9nsykbykogzicuk8xx788jcn`. `.tools/n6-final-deploy.log` and
`.tools/n6-final-deploy-status.json` record the update and finished status.
`.tools/n6-final-service-smoke.log`: authenticated public status 200, cap 10,000,
reserved 0, jobs 0, Fish disconnected; random HttpOnly/Secure/SameSite=Lax nonce
cookie accepted, invalid cookie 401, absent-episode review rejected 404 with
`accepted:false`, MCP exposes all 15 tools and read-only status succeeds.
No generation or provider calls; counts remain unchanged. Runtime credential was
read only from the existing private configuration and was not logged.

## Strict iPhone complete — clean

`.tools/n6-final-frozen-verify-ios.log`: completed report read in full; 52 pass,
zero failed, zero findings; 54 largest accessibility-text screens do not spill;
relaunch restores stored data. 1,248.2 s verification after build; compiler's existing
platform-accent note is explicitly not counted. Wide Mac-sized tests are scaled to
fit the phone and do not establish desktop target sizing; separate Mac captures do.
Both independent full functional suites and strict iPhone now pass on this exact
manifest. Keyboard-minimized simulator notice remains disclosed; earlier full-keypad
manual evidence is historical. iPhone delivery/captures/structural timing follow.

## Structural latency finding — gate held

The final Mac structural stress completed 20 removals on 1,950 clips /451 seeded
states, retaining 471 states and 1,930 clips with correct undo/redo and no native
budget or heap diagnostics. However observed publication was about 6–8 s and full
settlement 11–16 s (median 13 s), including automation scroll, IPC and view refresh.
This is not an isolated codec CPU benchmark and is too slow to treat as a usable
large-project editing gate. An incremental save prototype is being prepared outside
the frozen source; N6 remains open. No final source has yet been changed.

The first iPhone lost-response fixture run shared a mock server with Mac. Frozen
test clocks create the same deterministic client/delivery ID, so it received Mac's
already-acknowledged receipt. Its failed log is retained as
`.tools/n6-final-recovery-ios-shared-fixture.log`. A fresh isolated mock service
rerun passed 1/1 on the frozen iPhone source. This was fixture contamination, not
a demonstrated delivery bug in production. Each remaining fixture gets its own server.

## Freeze released for required performance correction

All three reviews, strict verification and both-host 20-removal baselines are complete.
The iPhone baseline also preserved 471 states but settled in roughly 10.6–13.0 s
(median 11.4 s), with publication around 5.9–6.4 s. Both baseline runs are retained.
All four final delivery fixtures passed after isolating each mock service.
The source freeze is now released to integrate the tested incremental save/read-flight
prototype. Existing green logs remain evidence for `72eb…`, not for the new source.
A new manifest, native timing/stress, regressions and review follow. No live credits spent.
