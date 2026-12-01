# Continuous implementation roadmap

The user requested completion of the full agreed roadmap without checkpoint handbacks.
Fable, Astra and Opus independently review the **whole project and cumulative changes
between milestones**. The final N9 Claude rechecks were rate-limited; the user explicitly
waived waiting, and their retries were cancelled. Astra completed all correction3 paths
and its remaining finding was fixed. No missing independent approval is implied.
Known subsequent work is recorded separately from defects in completed functionality.

## Current implementation gate

N0 is published as AppDrop build 8. N1 document identity is implemented and checked:
62 service tests / 395 assertions, clean TypeScript, 23 main native workflows on
Mac and iPhone, and a separate explicit cold-link/bookmark check on both platforms.
Fable, Astra and Opus completed cumulative reviews. Current-behavior findings were
fixed; see `docs/implementation-reviews/n1/resolution.md` for evidence and scope.

N2 is implemented and checked after the full three-agent review: one persistent
transport, continuous listening, safe preview handoff, global feedback and effective-mix
review context. See `docs/implementation-reviews/n2/resolution.md` for the final gate.
N3 is complete after all three cumulative reviews and their fixes: strict iPhone verify
is clean (37 workflows; 39 largest-text screens), and Mac has 36 passing workflows
plus one platform-only skip. See `docs/implementation-reviews/n3/resolution.md`.
N4 is complete after all three reviews and fixes: strict iPhone is clean (43 workflows,
45 largest-text screens), Mac has 42 passing workflows plus one platform-only skip,
and 75 data tests / 503 assertions pass. See `docs/implementation-reviews/n4/resolution.md`.
N5 is complete after all three reviews and corrections: strict iPhone is clean (48
workflows, 50 largest-text screens), Mac has 47 passing workflows plus one platform
skip, all four native delivery fixture variations pass, and 88 data tests / 621
assertions pass. See `docs/implementation-reviews/n5/resolution.md`.
N6 is complete and published as AppDrop build 9: both full native suites pass 55
workflows, strict iPhone is clean with 57 largest-text screens, all four delivery/recovery
fixtures pass, and wide/narrow repair preserves project and note bytes. See
`docs/implementation-reviews/n6/release-gate.md`. N7 is complete and published as AppDrop build 10 after all three cumulative reviews,
corrections, 231 data tests, native acceptance, keyboard inspection and service delivery.
See `docs/implementation-reviews/n7/release-gate.md` for exact baseline/final-delta
provenance. N8 is complete and published as AppDrop build 11 after the three cumulative reviews,
285 data tests, both full native suites, strict iPhone checks, sync/scale/boundary and
delivery fixtures, independent build and service deployment. See
`docs/implementation-reviews/n8/release-gate.md`. N9 production quality is complete and published as AppDrop build 12. See
`docs/implementation-reviews/n9/release-gate.md` for source provenance, reviews,
337 data tests, full native/strict checks, delivery, deployment and trial limits. The user clarified
that this is pre-GA and backward compatibility is not required. Historical migrations
must not hold up the work. Preserve current edits and source identity.

The repository index was preserved throughout; no commits were created.
No provider credits were spent in navigation checks. SDK feedback remains never.

## Native navigation milestones

1. N1: stable Shows → Show → Episode → Passage/review/history identities, cold links,
   episode-owned drafts and view bookmarks, unavailable-source recovery, stale-write guards.
2. N2: one root transport and audio owner, continuous browsing/inspection, separate focus,
   playhead and range, native completed/cancelled Back behavior and viewport restoration.
3. N3: one passage surface, previous/next context, local Arrange, numerical alternatives,
   safe edge gestures, pinned takes and direction. Preserve full mobile capability.
4. N4: one explicit audition target; exact parked episode return paused; original/current/
   candidate and actual contextual A/B; cached offline adoption and honest missing references.
5. N5: addressable review/receipt/history, replace-in-place review traversal, exact Send
   preflight, precision/import/export/outline sheets, reversible time-machine branches.
6. N6: wide Mac library/score/detail, narrow pushes, native menus and keyboard operations,
   iPhone accessibility/layout, full native workflow and audio parity gates.

## Implemented production roadmap

7. Providers/agents: Fish MCP subscription credits and live capability discovery; OpenAI
   and Grok speech generation/transcription/evaluation adapters; secure supplied keys;
   reusable show personalities/cast; durable background tasks; universal MCP plus an
   in-app assistant; source/revision-qualified proposals, comparison/accept/reject,
   user-selected auto-approval thresholds, cost reservations and a clear activity trail.
8. Cloud/offline: durable project/audio sync, local changes with apps offline, remote
   work with apps closed, optimistic concurrency and user-facing conflict audition,
   both branches retained, explicit publication and recovery of uncertain paid work.
9. Production quality: pronunciation internet research and comparison, pronunciation
   memory per show, audio evaluation/verification, music discovery on the wider internet
   with provenance and usable music beds (generation excluded from first iterations),
   capabilities-driven voice cloning, cache policy default Last 3 and configurable All,
   30–60-minute multi-speaker workflows, import/export WAV/MP3 and necessary audio formats.

Optional preference learning may use accepted corrections and praise, but a trained RL
system is not a first-release requirement. No video. macOS and iPhone both retain full
editing/approval capability. Initial user is one person; multi-user organization tooling
is not required. Provider consent/credentials and physical-device results must be
reported accurately; implement independent work while any necessary access is pending.

## Final acceptance

An external agent starts the Maya/Eli supplied-script episode; background generation
continues with apps closed; iPhone listens and marks Fix/Praise; exact review context
is sent; an agent returns proposals/takes; Mac compares and accepts locally; offline
trim/undo and cloud choice conflicts preserve both sides; pronunciation/music work
can be reviewed; history is auditionable; final WAV/MP3 export reflects the reviewed mix.
Use simulated-provider and bundled fixtures for repeated checks. Live provider work
stays within the existing 10,000-Fish-credit cap and explicit account consent.

### Recorded production follow-through from the N6 workspace reviews

Before final long-form acceptance, bound regenerable mix/normalized/export caches without
removing original recordings or referenced history; profile 10Hz listening lookup and
real many-recording native validation; reduce repeated waveform/header/arrangement
payloads; expose progress for long downloads and exports. These are explicit N9 quality
and retention checks. Mac Outline stack accumulation, stale activation and missing-media
repair are N6 correctness fixes, not deferred production work. See the N6 recovery gate.
