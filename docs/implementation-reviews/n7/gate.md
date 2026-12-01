# N7 cumulative review candidate

Frozen source SHA-256: `bd6afd048cc8b8c01ace12c93037ec92d144cc093155f6fc8bcdcd8d9b68de93`,
181 first-party files in `source.json` and `.tools/n7-packaging-source.json`.
N6 is the staged baseline; all unstaged/new first-party code is N7. No commits.

This is a source review gate, not milestone closure. Three independent cumulative
reviews run while the remaining native acceptance finishes. Do not count pending
commands as passed. Parent will read complete results and resolve findings before
closing N7, deploying or publishing. See `in-progress.md` for implemented scope and
explicit N8/N9 follow-through.

Read evidence so far:

- Complete data suite `.tools/n7-candidate-all-tests.log`: 217 pass, 2,127 assertions.
  TypeScript clean in `.tools/n7-candidate-types.log`. Contract has only the established
  platform-accent note, no new warning.
- Both native builds pass. Full Mac regression `.tools/n7-candidate-all-mac.log`:
  57 pass, zero fail, one iPhone-only skip; all seven summaries and exit status read.
- Both `.tools/n7-candidate-receipt-{mac,ios}.log` fixtures pass: playback blocks auto
  application; pause accepts once; authorization/history/Undo/Redo hold; owner rules
  save; mocked transcription completes and cached receipt/text reopens. No audio edit
  from transcription. Captures `navigation-n7-{auto,policy,task}-{macos,ios}.png`.
- The corrected production container builds and passes isolated Linux ARM64 smoke,
  with networking disabled, no keys, zero budgets. `.tools/n7-container-smoke.json`.
- Native evidence above uses earlier manifest
  `047e887332716344521c943d8ecc9cdee397d317ce8a688128cae92022d57d89`;
  only Dockerfile and tools/coolify_bundle.py differ. All client/service/dependency
  hashes are identical. The original manifest remains available in
  `.tools/n7-candidate-source.json`; no old result is relabelled as the newer source.

Pending at gate creation:

- Full iPhone regression (through passage tests, no failed file). The queued strict
  invocation uses the earlier manifest and will refuse the two packaging changes.
  `.tools/n7-remaining-acceptance.ts` waits for native prerequisites then runs strict
  iPhone on the actual packaging manifest; inspect `.tools/n7-packaging-verify-ios.*`.
- Current Mac/phone model and external-agent fixtures. Mac model forms pass on the
  packaging manifest; Mac external-agent fixture is running. Its earlier iterations
  passed both hosts, but those do not replace current evidence.
- Four fresh Send/lost-reply fixtures, queued by the same acceptance coordinator.
- Separate-workspace Mac build: `.tools/n7-packaging-repro-mac.log`, source verified
  before build; compilation still active. Shared pinned SDK and dependency cache,
  not a fresh-machine or physical-device claim.
- Expanded software-keyboard visual check, current evidence reconciliation, deployment
  and AppDrop build 10. Public service and AppDrop remain N6/build 9.

No real provider calls, keys or credits used. No SDK/vendor edits or SDK feedback.
Simulated audio/transport and simulator checks do not prove live model quality,
physical iPhone behavior or acoustic latency. Pre-GA backward compatibility is not
required. Do not expand the gate with migration work.


## Acceptance update after the initial review cutoff

Both full native reports are now complete and read in full: **57 passed / zero failed /
one platform-only skip on each host**. Their code/dependency hashes match the current
source exactly; only the two documented packaging files differ. Mac model controls and
external-MCP/assistant/lost-reply fixtures pass on the packaging manifest. The separate-
workspace signed development Mac build passed and all **60 studio files** matched before
and after; it shares the pinned SDK and dependency cache.

The original queued strict command exited 1 solely because it correctly refused the
obsolete packaging manifest. The acceptance coordinator has now started strict iPhone
verification on `bd6afd…de93`; it is **running, not green yet**. It will then run current
iPhone model/agent fixtures and all four Send/recovery variants sequentially. See
`acceptance-in-progress.json` for the explicit provenance and remaining statuses.
