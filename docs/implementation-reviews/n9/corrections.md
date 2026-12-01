# N9 initial review dispositions — correction candidate

Chronological dispositions against the original cumulative reviews and subsequent
corrections. The completed [release gate](release-gate.md) controls current status;
historical pending statements below describe their original checkpoint.

| Finding | Disposition |
| --- | --- |
| Fable A1, Opus M2: split fades | Preserve the original envelope span and offset across both pieces, including cuts inside a fade. Duplication intentionally copies the selected performance's envelope. Split/mix/codec regression checks cover this. |
| A2, Astra MCP controls | Strict MCP parser accepts options. A real in-process current MCP client exercises options, key immutability and unchanged recurring cast. |
| A3: stale transcript | Local binding records the initial source-passage signature. Script/trim/replacement/removal becomes stale; gain-only changes do not. Refresh cannot replace the original binding. |
| A4, Opus M1, Astra retention | Rank only unprotected generated alternatives. Newest protected takes do not consume the Last 3 allowance. |
| A5: filter equals cleanup | Independent persistent retention preference; display count changes no deletion policy. |
| A6–A8, Opus M3/L5: voice consent | Per-operation consent component resets. Uploads start as drafts. Verification requires a different hash uploaded after the clone's completion sequence. Bound recording labels, duration and hash accompany approval. Native fixture now uses two distinct local recordings; it claims only mocked verification. |
| A9, Opus L3 | Agent confirmation refused; explicit owner separate-retake approval is available in the native comparison. |
| A10, Opus L2 | Fish job keys reject different arguments. A pending retake blocks changed controls. Recovery atomically returns an accepted request or fences an absent request before clearing local uncertainty. |
| A11: Fish reservations | Deliberate conservative lifetime trial authorization, not account balance or reconciled billing. Console/native copy now says so. No actual credits spent. Verified USD settlement remains separate. |
| A12 | Import rechecks the accepted music licenses, even for a previously discovered candidate. |
| A13 | OAuth callback no longer mints an owner session. Existing owner connection authorization still applies. |
| A14 | Remove Error prefix and hide database/filesystem internals in public REST errors; preserve actionable validation text. |
| A15 | Explicit provider retry preserves retake_controls. |
| A16 | Voice claim/cancel both conditionally update draft/queued rows in a transaction; no dispatch after cancelled claim. |
| A17, Opus L4 | Failed uncertain upload explains inspection/separate request, without claiming an unavailable Resume path. |
| A18 | Compare native specHash to requested canonical plan hash, including persisted current status. |
| A19 | Music source/license are links, with retrieval date. |
| A20 | Passage More exposes pronunciation, Quality and music. |
| A21 | Playback index ignores zero-length intervals. |
| A22 | Transcript page resets on entry and clamps to nonnegative available pages. |
| A23 | Quality uses a dedicated contextual audition; no review-range mutation. Finding also opens its passage. |
| A24 | README/validation/status distinguish implemented N9 from pending acceptance. |
| A25 | Non-root image, health check, tests excluded from Docker context, public bind requires PUBLIC_ORIGIN. Both packaging paths still require smoke. |
| A26 | Round mix percentage, expose controls at passages; remaining minor presentation/advanced-schema polish is not a claim of completed live-model UX. |
| Astra Send mix context | Timeline carries role and mix. Each note retains its actual heard window with envelope clocks and speech intervals. Pending/cloud schemas validate the same payload. Packages bounded to 4 MB and 1,000 changes; later notes remain unsent. |
| Opus M4 | Correct extra iPhone Back. Missing timing values are excluded; zero is never substituted for missing evidence. Rerun required. |
| Opus L1 | Duck only audible scheduled speech: honor mute/solo/zero gain in the actual plan. The graph and draft audition share the current Solo scope. |
| Opus L6/L7 | Soft budget explicitly protects active and same-day files. Cleanup fails safe above metadata scan bounds; it never deletes unproven reachability. These are disclosed operating limits. |

## Known limits retained for trial

The original 1,950-clip native structural settle is 3–5 seconds versus about 0.7 s at
100 clips; fresh corrected measurements are pending. Publication is faster than full
view settlement. No claim of instant large-project editing is made.

Long render/MP3/import work is serialized and cannot currently be cancelled; signal
checks and normalization support cancellation. First-time normalization may delay
transport preparation. The 35-minute real-recording workflow passed on the first
candidate, but this does not establish a 60-minute latency bound. These inferred
responsiveness risks remain disclosed; live audio, physical iPhone, Bluetooth, billing
and actual-human Fish verification require connected-device/provider evaluation.

Raw advanced schema JSON remains available where no simple native control applies.
No provider capability, verification result or measurement standard is invented.


## Correction2 review outcome and correction3

Astra confirmed three additional defects: Last 10 storage misbinding, Solo leaking into
full-mix Quality auditions, and missing owner authorization after an uncertain candidate.
They are corrected in source with a separate prepared-copy regression (11 tests / 58
assertions and clean contract/TypeScript checks) followed by fresh root validation.
The queue check now runs inside both immediate enqueue transactions and includes all
candidate jobs on the line; exact-key recovery remains free. The native display reports
uncertainty independently of the visible take count, disables the ordinary request,
and retains the explicit owner authorization action. Quality auditions ignore transient
editor Solo and identify themselves as the full measured mix. Storage Last 10 changes
only retention, with a native display-independence assertion. Ducking copy follows the
actual audible-scheduled-voice policy.

Astra's correction2 report explicitly read only 69 of 289 manifest paths. It is useful
review evidence, not the requested complete cumulative sign-off. Fable and Opus's
correction2 runs hit provider rate limits and produced no completed report. Their old
automatic resumes were cancelled because correction2 is superseded. All three final
review gates remain open; the next Astra review must complete omitted coverage as well
as examine the corrected source.

The correction2 native acceptance completed data/types/audio/cache/quality, Mac build,
all six creative/provider fixtures, real 35-minute recording session and small/large
Mac structural checks. Its full Mac run was stopped when source was superseded; it is
not counted as green. `.tools/releases/n9-correction2-source.tar.xz` retains the source.

Deployment preflight found the current `/data` owned by root (0700; SQLite 0600).
Before switching to the non-root image, migrate ownership to UID/GID 1000 using a
one-shot task on the old service, verify, then remove the task. Preserve every byte;
no live deployment has yet occurred for N9.


## Deployment argument-limit probe (source remains frozen)

The HTTP-body update removes the local CLI argument limit but does not remove
Coolify's remote Dockerfile installation limit. Upstream ApplicationDeploymentJob
base64-encodes the entire Dockerfile into one remote shell argument. Current source3
bundle is 111,374 Dockerfile bytes / 148,500 encoded bytes; an isolated Linux spawn
reproduces E2BIG at that size. Therefore local container startup alone is insufficient
for the hosted deployment gate. No N9 deployment has been attempted.

An isolated prototype keeps dependencies in an 18,704-byte bootstrap Dockerfile
(24,940 encoded), stores the exact service archive in a private deployment-sources
subdirectory of the existing persistent volume, and pins its SHA-256 in the image.
Startup validates its hash, exact three-file allowlist and size bounds before running
as UID1000. Prototype tests cover startup and rejection of altered source. This is not
yet integrated into frozen first-party tooling; its private, idempotent source transfer
and ownership transition need final implementation and review before rollout. Ordinary
self-contained Docker builds remain available independently of the Coolify packaging.


## Final correction3 review and delivery resolution

Astra read every one of the 291 correction3 paths and found one P2: the draft level graph
ignored Solo while A/B respected it. The graph now uses the exact Solo-qualified render
plan; changing Solo invalidates its resource and stale A/B requests are refused. Focused
sample-by-sample tests and native music A/B on both platforms pass. The full Mac suite
passes 60 workflows. Strict iPhone completes with zero failures/findings; its full report was read.

The user said “okay get it done, don't wait up for claude limits”. Final Fable/Opus retries
were cancelled accordingly. Their initial cumulative reviews remain evidence; no final
Claude review or independent approval is claimed. Astra's correction3 is complete.

The deployment argument-limit issue is resolved by a small Coolify bootstrap and a
hash-pinned private source archive on persistent storage. Startup verifies exact members,
size and SHA-256 before extraction. Transfer uses a short-lived, source-IP-restricted LAN
endpoint; credentials are never in the artifact or logs. Bounded disabled one-shot tasks
verify transfer, back up the database and change persistent ownership to UID/GID 1000;
completed tasks are removed. Both packaging paths and rejection probes pass. Hosted
N9 deployment gpikhjh1hzibekilf240awio is finished and read-only smoke discovers 51 MCP
tools with no jobs, keys, reservations or provider spend. The CLI deployment command
succeeded; the helper now uses that same supported CLI dispatcher. This tooling-only
correction changes no service or native source and needs no second deployment.

Final Mac structural evidence: 20/20 removals on 1,950 clips with 451→471 states,
constant stack depth 3, median settlement 3.29 s / maximum 3.93 s. All four Send/recovery
variants pass on the final native baseline. Separate-workspace Mac rebuild matches all
94 studio files before and after compilation, using pinned shared SDK/dependencies.


## Passage navigation bar correction

The final strict iPhone attempt reported 56 passes and four failures: the native
Listen/Arrange segment was unavailable on narrow passage screens. Layout/contrast and
62 largest-text screens had zero findings. Generate, More and Mix consumed the bar's
trailing width and displaced the segmented title. Generation and mix now live inside
More, alongside research/checks; the bar keeps Back, Listen/Arrange and one More icon.
A permanent native workflow exercises both modes and both moved actions. The music
fixture follows the new menu. Fresh targeted and full native runs are required.
The deployment helper's dispatch is corrected to the successful Coolify CLI command;
its unknown-reply fence remains in place. App/service/native Swift logic is unchanged.


## Final acceptance

Corrected source `f469743f207c3cef22e99954c1774a61dcdf3b31ccd315338aa7ac97837e9774` passes 61 Mac workflows and 61 strict iPhone workflows, zero failures/findings and 63 largest-text screens. Both focused passage suites pass 10 workflows, including the formerly missing native mode control and both moved actions. Both final music/export fixtures pass. The separate-workspace rebuild and development-signed Mac package match this source. AppDrop 12 is published. Earlier pending/failure records remain historical evidence, not current gate status.
