# N8 implementation notes

N7 is published as build 10 and staged without commits. N8 is unstaged and not
released or deployed. The public service remains N7. No real provider calls have
been made during this milestone.

## Implemented

- Immutable, validated episode archives, complete history/review/audio manifests,
  CAS publication, retained competing branches, paginated discovery and unique
  lowest common ancestors. A lost request can be looked up or retired atomically;
  a delayed original cannot publish after retirement.
- Scoped modern MCP branch discovery, readable paginated timelines, exact heard
  notes, proposal edits while apps are closed, and bounded audio upload. Proposal
  scope cannot publish its own branch or use owner REST decisions.
- Native SHA-256 and PCM metadata, 4 MiB transfers outside the JavaScript heap,
  resumable parts, staged final assembly and identity checks. Existing generated
  audio can be registered without another generation. Original canonical recording
  paths survive devices. A path/content collision preserves both versions.
- Explicit integrity repair can rebuild damaged cloud audio from retained verified
  pieces while they are kept: the hourly sweep deletes the pieces of verified audio
  once they are a week idle and the blob still hashes to its identity (they are a
  same-disk duplicate; Dec 5 2026 they were 5.4 GB). After that, and for audio that
  never had pieces, repair marks the audio unverified and the next share from a device
  with the original uploads it again. Repair never generates.
- Durable native outgoing snapshots and progress, exact retries, immutable branch
  cache, local/cloud/common-base comparison, independent-edit merge, conflicting
  comments and Keep both, and guarded local adoption.
- Native episode Sync route, A/B over an aligned whole-episode window, per-passage
  context, merged audition, one transport, and source-qualified responses. Adoption
  preserves both complete histories with unique local revisions. Imported agent
  receipts remain in the original immutable raw archive rather than being rewritten
  as locally approved receipts.
- Heard-note context maps preserve original note bodies, uncertain Send payloads
  and delivered snapshots while referring to the imported local history revision.
  New Send receipts retain those context mappings too.
- Project/review/sync adoption uses a durable roll-forward intent, with recovery
  before document reads/writers. Pre-adoption restore points include complete local
  history and notes, and can be heard and restored locally.
- Native cold-open prefers the published editable archive, including imports and
  notes, over the generation-only episode. A late download rechecks local work.
- An explicit local-session cloud copy keeps the old session and history. Cloud
  draft script/cast reopening creates a separate local copy. Neither operation
  submits generation.
- Eligibility presentation now checks the newest shared show-policy cache, matching
  the final automatic-application guard.

## Additional completed behavior

- Portable history origins deduplicate repeated two-device exchanges without losing
  original heard-note or receipt bodies. Complete archives retain undo/redo branches.
- Shared cast reconciliation offers explicit voice/control and personality choices,
  preserves the old show and supplied scripts, and invalidates stale preparations.
- Sync comparisons push into a native screen with immediately visible A/B controls,
  actual audition waveforms, a listening label, and source/destination windows for moves.
- Cloud-qualified links resolve the verified show owner; foreign-show links fail.
- Missing published imported audio can be repaired even when it is used only by history.
  Unpublished imports require their original file and never report a false repair success.
- Deleting an addressed passage returns to the existing score rather than duplicating
  the wide workspace or leaving the phone on a deleted passage.

## Evidence recorded so far

- Current data suite: `.tools/n8-candidate-data.log`, **266 tests / 2,546 assertions**,
  zero failures. `.tools/n8-candidate-types.log` is clean.
- Prior full native sync fixtures passed on Mac and iPhone: actual imported WAV download
  with matching hash, aligned A/B, adoption retaining both histories, uncertain publication
  lookup after a third head arrives, fresh-device opening, history-only import repair,
  local-to-cloud copy, and explicit cast reconciliation. Logs:
  `n8-ready-native-{mac,ios}.log`. These predate the final deletion/repair correction.
- Enhanced fixtures on the candidate add an actual offline manual volume edit and an
  explicit competing-cloud conflict choice. Their final results are pending.
- Previous full Mac suite completed with **58 pass, one failure, one platform skip**.
  Its one failure exposed an extra stack entry after deleting a direct-linked passage;
  the corrected candidate uses the existing episode visit. It requires a green rerun.
- Pure Swift transfer checks cover exact bytes, short final part, bad digest, path
  collision and corruption restore. Source-level checks cover canonical links, full
  published-archive reopening, crash roll-forward, uncertain publication fencing,
  exact heard notes, repeated exchange growth and shared cast preservation.
- The 650-clip / 501-state source probe archives about 2.2 MiB; this is not native
  performance evidence. The portable snapshot API limit is 16 MiB, while the native
  JSON response bound is 8 MiB. Do not claim larger native acceptance.
- Native fixtures copy audio inputs before service registration. They never mutate the
  repository asset inode, provider accounts, or the user's running Mac editor.

## Remaining gate

Complete candidate native fixtures and full suites, strict iPhone verification,
current screenshot inspection, long-form native archive checks, Send/recovery regression,
separate-workspace build, all three independent cumulative reviews and fixes. Then
perform service deployment smoke and AppDrop build 11 publication. N8 is not released.

N9 remains authorized: pronunciation research, music discovery and beds, quality
verification, capability-driven voice cloning, real retention policy, long-form
performance and the final agent-to-listener acceptance scenario. Live provider and
physical-device quality remain unverified until actual credentials/devices are available.
