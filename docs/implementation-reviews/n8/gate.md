# N8 cloud/offline sync — review candidate, not release acceptance

The user authorizes all milestones without handbacks and asks Fable, Astra and Opus
individually to review the whole cumulative project between milestones. N7 build 10
is the staged baseline. N8 is unstaged/untracked. No commits or index changes are allowed.
Pre-GA backward compatibility is not a requirement.

Candidate: `review-source.json` / `.tools/n8-candidate-source.json`, **217 files**,
SHA-256 **96470d2ad2b26fbd137c0e51519d6b00d568966c2e066fd25a4f4aaabc87f3f1**.
Verify all hashes before and after review using `tools/source_fingerprint.py`.

## Implemented scope

Immutable complete episode archives and all-history media manifests; resumable verified
native audio transfers; CAS heads and retained cloud branches; offline edits; aligned
local/cloud/merged audition with explicit conflict decisions; exact heard-note contexts;
portable origins preventing repeated history duplication; crash-safe adoption and local
restore points; lost-publication lookup/retirement fencing; local-to-cloud episode copies;
shared cast reconciliation preserving original shows/scripts; published imported/history
media repair; canonical source/show links; scoped external MCP work while apps are closed.
See `docs/N8-IMPLEMENTATION-NOTES.md` and `docs/N8-SYNC-PLAN.md`.

## Completed evidence and provenance

- Current full data suite: `.tools/n8-candidate-data.log`, **266 pass, 0 fail,
  2,546 assertions**. `.tools/n8-candidate-types.log` is clean.
- Previous full native sync workflow passed on both platforms:
  `.tools/n8-ready-native-mac.log` and `n8-ready-native-ios.log`. It verifies real imported
  bytes, A/B, adoption, both histories, lost reply plus third arrival, fresh store,
  history-only audio repair, local cloud copy and explicit cast reconciliation. Provider
  calls are zero. Current enhanced fixtures add an actual manual offline edit and an
  explicit conflicting gain choice; their results are still pending below.
- Previous full Mac regression: 58 pass, 1 failure, 1 iPhone-only skip. The addressed
  deletion stack failure is corrected in current `afterSaved`; **a green rerun is required**.
- Pure Swift transfer tests and source-level HTTP/MCP, canonical link, offline reopen,
  roll-forward, exact heard-note, repeated-device-exchange and cast tests pass.
- Current captures are `docs/ui-audit/evidence/navigation-n8-{sync,cast}-{macos,ios}.png`.
  The earlier iPhone sync capture was visually inspected: A/B and its active label are
  visible with actual envelopes and a single transport. Enhanced fixtures recapture.

## Pending — do not count as green

The background coordinator `.tools/n8-candidate-acceptance.ts` waits only for the native
Mac sync result (never reviewer status), then runs full Mac regression, enhanced iPhone
sync, strict iPhone verification and all four Send/lost-reply variants. Result paths:
`n8-candidate-native-{mac,ios}.log`, `n8-candidate-all-mac.log`,
`n8-candidate-verify-ios.log`, `n8-candidate-{send,recovery}-{macos,ios}.log`,
`n8-candidate-acceptance-results.json`. Read complete finished logs; partial logs are pending.
Separate-workspace Mac build `n8-candidate-repro-mac.log` is underway with all 74 studio
files hash-checked; SDK/dependencies are shared/pinned, not a fresh-machine build.
Long-form native archive performance, a native cold-link check, visual accessibility,
service deployment/smoke and AppDrop build 11 remain release gates. The source-level
650-clip / 501-state ~2.2 MiB probe is not native performance evidence.

## Review scope and boundaries

Each reviewer covers **all** cumulative layers independently: native navigation and
innovative but usable audio workflow, data/history/audio, service/providers, scoped MCP,
security/ownership, sync/conflicts/offline/recovery, test validity, packaging/deployment,
and documentation. No scope split. Source defects and missing evidence are distinct.
Use prior N7 resolution/release documents to avoid reopening already-fixed stale reports.
N9 pronunciation research, music discovery/beds, expanded verification, voice cloning,
real cache policy and long-form payload/performance work are later authorized scope;
do not present them as already implemented or as N8 defects by themselves.

No paid provider calls, deployment, UI drive, native build, credentials reads, source/test
edits or child delegation during review. Only write your assigned report. Unit/types and
small temporary probes are allowed. Do not touch the Git index. Preserve user's Mac
PID 11595. No SDK/vendor edits or feedback; `EXACT_FEEDBACK=0`.

The native JSON response bound is 8 MiB, service snapshot bound 16 MiB. Generated fixtures
use copied media, never hardlink the source repo assets. Physical device, Bluetooth and
live model-quality results remain unverified. Public service still runs N7.
