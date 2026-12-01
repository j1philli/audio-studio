# N8 final candidate — cumulative re-review and pending acceptance

Source: `.tools/n8-final-source.json` / `final-source.json`, **221 files**,
SHA-256 **5ab98732b8297fb7904dca2dd844191158c0c97b3a4ccba127951cf9b5cb136c**. Verify at start and end. Initial reviews/resolution are in this
folder; all three independently covered the entire cumulative project. This final
review is warranted by the substantial bounded-hash/validation/cache changes after
actual long-form CPU and heap failures, plus integrated-ancestry correction.

The parent fixed initial findings without delegated implementation. No commits or
index changes. Pre-GA compatibility is not required. All milestones remain authorized;
N9 is still later scope and the public service remains N7/build 10.

## Changes to assess in the entire-project review

- Recorded publication authorization never advances to an unheard head. Both histories
  and precise delivered-note audio survive combined Send, lost replies and reopening.
- Foreign clip allocators and adopted clip IDs remain valid/stable. Restore points reuse
  portable origins. Project/review locks and source-specific roll-forward preserve an
  unrelated episode's receipt across termination.
- Native conflicts have passage identity, readable gain/timing, visible choices/counts;
  canonical cold links load their requested comparison. History has precise seeking.
- Native transfer staging is removed after use/success; incomplete downloads resume.
- Normal Dockerfile includes the shared module closure. Coolify includes console HTML
  and minifies within its argument bound. `.dockerignore` is supplementary packaging
  evidence outside the manifest catalog; hash 2654d594f244bf19d7a4ca2b8d954430dc0b40b215166938a0658f6f1a8e554d.
- Large archive hashes are streamed in bounded turns with exactly the old canonical/wire
  identities (escaped Unicode/numeric-key tests). Async validation uses the same
  validation generator as the synchronous service. Decoding/adoption remain lazy.
  Only one branch is memoized; disk byte hashes are checked and altered bytes revalidate.
  Memoization no longer retains full serialized branch strings. Assess ownership,
  mutability, cancellation, integrity and memory, not merely passing happy paths.
- An adopted branch is included in subsequent common-ancestor discovery. A removed
  adopted passage must not return on re-comparison. All integrated parents are retained
  until an uploaded retained/published version summarizes them. Ancestry is bounded,
  ambiguous lowest common ancestors remain explicit, and CAS publication authorization
  stays independent of the merge base. Both service and offline cached graph paths changed.

## Evidence completed before the final freeze

- `.tools/n8-final-data.log`: **280 pass / 0 fail / 2,622 assertions**, 76 files.
  `.tools/n8-final-types.log`: clean. Helpers' later refusal-pattern strengthening
  changes no runtime code or test assertions.
- Corrected enhanced Mac sync completed on `e50b46…`: offline edit, explicit conflict,
  third head BEFORE adoption plus Refresh/Share, lost-reply recovery with a later head,
  canonical cold comparison link, exact imported bytes, fresh store, history-only repair,
  local cloud copy and explicit cast reconciliation. Zero provider calls. This precedes
  bounded-processing changes; it is regression evidence, not same-manifest final acceptance.
- `.tools/n8-memory-scale-macos.log`: native **650 passages / 501 states**, 1,686,605-byte
  synthetic archive; cold canonical open, Refresh, A/B and adoption succeed with **503
  states**, zero refused/limited/dropped calls and no provider calls. Source is
  `.tools/n8-memory-source.json`, before the ancestry-only corrections. Total driven
  workflow **157.9 seconds**, including driver overhead. This proves functionality and
  bounded execution, not responsiveness. N9 must reduce the remaining costs.
- Two earlier long-form attempts failed honestly: first a CPU-budget refusal, then a
  heap abort with the overly retained cache. The successful one follows streaming,
  asynchronous decoding/validation and single-entry byte-hash memoization. Do not cite
  those failures as unresolved without checking the changed code and successful evidence.
- Corrected separate-workspace Mac build matched all 74 studio files on `e50b46…`.
  Shared pinned SDK/dependencies, not a fresh-machine build. It needs a current refresh.
- Actual normal and Coolify Linux images have passed health, console/pair controls/CSP,
  owner providers and authenticated sync missing-episode handling with networking disabled.
  New final images/smoke are running separately and must be read before final acceptance.

## In-flight final acceptance — never count partial logs green

`.tools/n8-final-acceptance.ts` records exits in `n8-final-acceptance-results.json`:
both native builds, enhanced sync and long-form on Mac and iPhone, full Mac suite,
strict iPhone verification, then all four Send/recovery variants. Logs use
`n8-final-{build,sync,scale,all,verify,send,recovery}-*` under `.tools`. The coordinator
cancels its own children on error. Read finished logs once at your cutoff; don't poll.
A new final container build/smoke is in `n8-final-{docker,coolify}-build.log` and
`n8-final-container-smoke.log`. Current captures are produced by the enhanced fixture
under `docs/ui-audit/evidence/navigation-n8-*`. Release/deploy/AppDrop11 remain pending.

## Review boundaries

Each reviewer independently covers ALL cumulative layers and distinctive usable audio UX,
not a scope split: native iOS navigation/Mac workspace, data/history/review/audio, service,
all providers/agents/MCP scopes/budgets/keys, sync/offline/merge/transfers/recovery,
tests/evidence/security/packaging/documentation. Include concrete file/line reproductions,
practical fixes/checks, objections and design feedback. Separate confirmed defects,
inferred risks, pending evidence and later N9 scope. Don't repeat stale findings that
have been resolved. No need for backwards migrations or GA organization tooling.

Only write your assigned final report. No other files/index/commits, native builds,
UI drives, deployments, provider calls, real credential reads or child delegation.
Pinned Bun `.tools/bun/bun-darwin-aarch64/bun`; `EXACT_FEEDBACK=0`. Unit/type checks and
small temporary probes are allowed. Preserve Mac PID 11595. Do not read other current
final reports. Physical-device, Bluetooth and live-provider quality remain unverified.
N9 pronunciation/music/verification/cloning/retention/performance remain authorized but
unimplemented; `.tools/n9-preparation` contains prototypes only, not delivered features.
