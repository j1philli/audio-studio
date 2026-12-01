# N9 — production-quality trial release gate

**[Install AppDrop build 12](https://appdrop.app/d/hc4mgcde3d).**
[Download the development-signed Mac app](../../../.tools/releases/Audio-Studio-N9-macOS.zip).
All agreed N1–N9 implementation milestones are delivered as a pre-GA trial. Real account
consent, physical-device testing and live-model quality remain separate.

## What this milestone delivers

The editor now carries a supplied script through show-owned voices, background generation,
passage editing, review comments, agent proposals, listening before acceptance, offline
work, conflict choice and credited WAV/MP3 export. iPhone uses native navigation and a
persistent transport; Mac provides the library, score/timeline and passage inspector.
Classic waveform work and generated-performance controls share the same audio model.

N9 adds source-bound local signal checks and imported-recording transcription, cited
pronunciation research with retained reference-audio comparison and show memory, sourced
internet music with provenance, reversible fades/ducking, capability-led Fish voice
operations and consent, passage provider options, and protected unused-take retention
independent of display filtering. It also reduces repeated waveform payloads and indexes
playback selection. Measurements are sample peak/RMS/clipping/silence, not LUFS/true peak.

## Validation and source provenance

The native release manifest is [release-source.json](release-source.json), SHA-256
`f469743f207c3cef22e99954c1774a61dcdf3b31ccd315338aa7ac97837e9774`, 293 files.
The machine-readable [acceptance record](acceptance.json) keeps baseline identities,
component deltas, timings and live-service results.

- **337 data tests / 6,988 assertions**, zero failures; TypeScript and contract checks pass.
- Both final native builds pass. **Mac: 61 workflows, zero failures, one phone-only skip.**
- **Strict iPhone: 61 workflows, zero failures/findings; 63 largest-text screens.**
- Final Solo-aware music graph/A/B workflows pass on Mac and iPhone.
- All four native Send variants pass on the prior `2cf490af…` baseline: ordinary delivery and lost-response recovery
  on both platforms. Packages preserve the heard audio and later unsent edits.
- The correction3 baseline completes all seven provider/creative fixtures on both hosts:
  uncertainty authorization, pronunciation/reference A/B, model options, retention,
  separate consented voice uploads/verification, music/export and imported transcription.
  Quality under Solo also passes. The final native deltas are the Solo-qualified mix graph and the narrower passage bar;
  focused sample-by-sample tests and full native suites cover that change.
- A real **35-minute / 400-clip / 16-distinct-recording** session passes on both platforms
  on correction3, including playback advancement, offline edits, undo/redo, notes and
  whole-session signal measurement. These are actual local system-voice PCM files,
  not live Fish output or a claim of a one-hour physical-device listening session.
- The final Mac structural run completes 20 removals at 1,950 clips / 451 initial states,
  retains 471 states and undo/redo, and holds stack depth 3. Median settlement **3.29 s**,
  maximum **3.93 s**, versus roughly **0.3 s** to publish each saved file. Correction3
  iPhone: median **3.40 s**, maximum **3.72 s**. Settlement includes IPC/view refresh.
- Separate-workspace Mac rebuild passes with all **94 studio files** matching before
  and after compilation. SDK/dependencies are pinned and shared; this is not a clean
  new-machine installation claim. The owner’s running Mac process was preserved.
- Current captures include wide Mac Arrange, the corrected native phone passage bar, full numeric keyboard
  and Mac mix controls. The keyboard check enters exact start/end values with native Done.

Component evidence is retained at its actual baseline, not relabeled as final-hash work.
The `2cf490af…` baseline and final source differ only in the passage header, its permanent
native test, the music fixture menu step and deployment CLI dispatch. Both final full
native suites and targeted passage/music checks pass. Service and Swift are byte-identical;
rebuilding the service archive and bootstrap produces exactly the deployed bytes.

## Reviews and corrections

Initial independent cumulative Fable, Astra and Opus reviews are retained alongside the
correction reports. Implemented-scope findings were corrected, including protected-take
retention, split-bed envelope clocks, consent before reference upload, post-prompt voice
verification, MCP option validation, immutable retake recovery, heard-mix delivery metadata,
stale transcript/measurement checks, native retention controls and full-mix Quality audition.

Astra’s correction3 review covers **all 291 paths** and finds one remaining P2: the graph
ignored Solo while A/B respected it. The graph and audio now share the same Solo-qualified
plan and invalidate together. Final Claude rechecks hit rate limits. The user explicitly
said to finish without waiting; queued retries were cancelled. No final Claude approval
or replacement independent sign-off is implied. See [corrections](corrections.md).

## Deployed service

Coolify deployment **gpikhjh1hzibekilf240awio** is finished at
**https://audio.j1philli.gg**. Public HTTPS smoke passes health, owner nonce session/CSP,
modern MCP negotiation and discovery of **51 tools**. Service and persistent data run as
UID/GID 1000. Existing data was backed up and retained.

Both ordinary and Coolify Linux images build and pass isolated health/owner checks.
Coolify’s remote argument limit is handled by a small bootstrap and private source
archive with SHA-256 **0b2c89cfab5d4e78b4994a0b470c9a4506e9d338699e708840cb5d35961bdae4**.
Startup enforces size, hash and exact member allowlist; corruption and unexpected-member
probes fail safely. Temporary source transfer is random-token and source-IP restricted,
closes after verification, and never includes account secrets. Disabled one-shot tasks
are removed after successful transfer/backup/ownership verification.

## Explicit trial limits

**Zero paid provider calls or credits were spent.** Fish remains disconnected; supplied
OpenAI/xAI keys are absent and dollar caps are zero. Jobs and reserved credits remain zero.
The Fish authorization ceiling remains 10,000 credits. Provider fixtures mock remote
responses and establish workflow behavior, not real-model quality or billing.

Physical iPhone, Bluetooth latency, battery/production throughput, live cloning and
actual-human verification remain unverified. Signal checks do not certify pronunciation,
emotion or identity. Sourced evidence and licenses remain visible for owner review.

Large structural updates still take several seconds. Long rendering, MP3 encoding and
imports are serialized and non-cancellable; normalization can delay first playback.
Active/same-day cache files may exceed the soft budget. The cloud archive limit remains
4 MiB; larger local edits remain saved. Optional trained preference learning/RL, video
and generated music are outside this agreed first release.

The development-signed Mac ZIP is not notarized. Its code signature was verified; the
existing owner app was left running. Native menu screenshots made by agent activation
are labeled as agent projections; they are not substituted for platform-touch captures.

Platform-touch inspection also confirms the actual UIKit passage menu with generation,
mix, pronunciation, audio checks and music actions. Evidence: `navigation-n9-header-native-menu-ios.png`.
