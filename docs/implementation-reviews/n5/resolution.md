# N5 combined review corrections — complete

All three independent full cumulative reviews completed: Fable, Astra and Opus.
N5 is complete after the corrected complete native reports below. N4 is staged as the
baseline; all N5 source corrections remain unstaged for review.

The original full Mac run was red: **45 passed, 1 failed, 1 iPhone-only skip**.
Strict iPhone finished with **45 passed, 2 failed**, plus **one largest-text finding**
across 49 screens. The failures were the hidden Praise confirmation and the Apply
hit during the native keyboard-dismiss transition; the layout finding was the raw
import error's long token in the transport. The original source stayed frozen to
the end; these results are retained in `n5-all-mac.log` and `n5-verify-ios.log`.
Focused new workflows did not establish that edited existing files were green.

## Implemented corrections

- One optimistic source/note-qualified draft controls outbox and detail comment fields.
  Fields are not remounted on each save. Dedicated serial saves carry expected note
  versions, reject stale overwrites, and retain unsaved text with per-note errors.
  Acknowledged matching drafts are pruned without changing the text/caret. Preflight
  waits for pending comment saves. Native A → detail B → Back B → BC/reopen coverage
  is added; stale-version protection is independently exercised in the data suite.
- Send resolves the URL and credential before marking an attempt. Deliberate feedback
  rejections have a matching machine code/ID and do not lock an initially unattempted
  package. A rejection on a retry never erases earlier genuine uncertainty. Generic
  proxy responses, network/JSON/5xx failures and unverifiable acknowledgements remain
  uncertain. First-attempt service origin is pinned for retry/reconciliation.
- Resolve delivery atomically finds a matching service receipt or retires the absent
  ID. A retired ID rejects even a delayed original POST. Only a matching acknowledged
  receipt becomes a delivered local receipt; retired package notes remain unsent.
  Exact payload comparison uses the same normalized service schema as submission.
- Review batches contain changed versions only and at most 1,000 notes. The 1,001-note
  regression delivers batches of 1,000 and 1, without losing or trapping notes.
  Preflight labels New/Updated/Withdrawn. Send/prepare/discard/resolve results are
  scoped to their package/source/route, and stale success is tested in the native fixture.
- A previous import error is scoped out of a newly opened Import sheet. The transport
  retains a concise, dismissible failure while independently showing new saved-note
  status. Live audio errors retain priority. The Arrange drag readout is restored.
- Point notes show one timestamp; note traversal lives in the native navigation bar.
  Delete has destructive treatment, and the outbox retains Undo deletion. Outline has
  an empty state and keyboard Play/Pause/Done controls.
- History labels distinguish linear edits from actual branch points; navigation follows
  parents and explicit children. Before/After audition uses a common window and keeps
  position. Context is honestly bounded to 20 seconds; full revision remains available.
  Immutable abandoned audio remains auditionable. A persistent clip-ID counter removes
  unbounded argument spreading across history; a million-historical-ID regression passes.
  Full snapshot storage size remains a production-scale persistence concern for the
  remaining quality work; this does not claim delta/journal storage is implemented.

## Current evidence

**88 unit/data tests / 621 assertions pass**. TypeScript and Contract compilation pass;
only the pre-existing platform accent note remains. Logs `.tools/n5-reviewed-unit.log`,
`n5-reviewed-types.log`, `n5-reviewed-contract-final.log`. Both native builds succeed.
The actual corrective regression runs are `.tools/n5-reviewed-all-{mac,ios}.log`.
Read their complete results before recording them as green. The corrected strict
phone audit and native normal/lost-response Send fixtures still need to be completed.

Process correction: every edited native test file is run on both hosts before the
next frozen gate, then strict iPhone verification is run to completion without source
edits. Native Send remains a separate explicit fixture; its reproduction is documented
below and must be included whenever delivery changes.

## Repeatable native Send check

From repository root, start the isolated mocked server (no provider network calls):

```
.tools/bun/bun-darwin-aarch64/bun tools/native_review_fixture.ts
# Add --lost-reply to test uncertainty and receipt resolution.
```

It creates an isolated temporary service, generates a local system-voice episode and
writes `studio/tools/n5-native-preflight.test.contract`. In another terminal run:

```
tools/native.sh agent macos --seed 111 --storage n5-send-mac --test tools/n5-native-preflight.test.contract
tools/native.sh agent ios --sim 9B3701AE-4762-4A97-9A08-89D72FC0EB2B --seed 222 --storage n5-send-ios --test tools/n5-native-preflight.test.contract
```

Use new storage/seed values for a fresh scenario. Stop the fixture with SIGINT/SIGTERM;
its handler closes the service/SQLite and removes temporary data. The generated plan
is outside default offline suites, so their green status never implies Send coverage.

No real provider credits have been spent. The hosted service update for reconciliation
was queued as Coolify deployment `sny0ew5gkbxexovwbx6he7yl`; final readiness is recorded
only after its status and live protocol checks are read. No SDK changes/feedback or
physical-device/presentation-latency claims are made.

The corrected full Mac suite completed green: **47 passed, zero failed, one iPhone-only
skip** across all six files (`.tools/n5-reviewed-all-mac.log`). This includes the edited
existing app/continuity workflows and the new shared-comment/history comparison check.
The full iPhone regression remains running; no green result is assumed yet.

Coolify deployment `sny0ew5gkbxexovwbx6he7yl` finished successfully. Live authenticated
readiness returned HTTP 200, Fish disconnected, budget 10,000, reserved 0, jobs 0.
A rejected feedback request for an impossible generated UUID returned HTTP 404 with
`code=review_rejected, accepted=false`, proving the new transactional rejection protocol
is served without writing feedback or starting provider work. `.tools/n5-live-readiness.log`.

The corrected complete iPhone regression is also green: **48 passed, zero failed**
across all six files (`.tools/n5-reviewed-all-ios.log`). Both edited test files and
all new workflows have now completed on each host before the next frozen gate.
The explicit lost-response native Send fixture passes on both hosts, including the
new Resolve button, matching immutable receipt, later unsent text and fresh-preflight
status scoping (`.tools/n5-reviewed-send-lost-{mac,ios}.log`). Direct-success Send is
being checked separately; strict iPhone layout/relaunch is still pending.

Direct-success native Send also passes on both Mac and iPhone, including a second
preflight with no stale success/error (`.tools/n5-reviewed-send-normal-{mac,ios}.log`).
Both normal and lost-response fixture modes have now completed on both hosts, and
the fixture server was stopped with its cleanup handler. The final strict iPhone
run is `.tools/n5-reviewed-verify-ios.log`; source is frozen in
`.tools/n5-reviewed-source.json` throughout it. Do not close N5 until its complete
report is read and all app findings are resolved.

## Final gate — passed

Frozen fingerprint: `e8d61c3d06b4297c2d1ffd91754fcda3fe21aea99e9f6905d102eba9fe3ccc9b`.
All recorded first-party hashes in `.tools/n5-reviewed-source.json` remained intact
throughout final verification. The initial red reports above remain review history;
these complete results supersede their pending status.

- Strict iPhone: **48 passed, zero failed; clean**, with **50 largest-text screens**
  fitting, light/dark first/end screens and native relaunch passing. No app findings.
  `.tools/n5-reviewed-verify-ios.log`, 870.5 seconds.
- Full Mac: **47 passed, zero failed, one iPhone-only skip**. Full iPhone regression:
  **48 passed, zero failed**. `.tools/n5-reviewed-all-{mac,ios}.log`.
- Native normal Send and accepted-but-response-lost/Resolve both pass on **both hosts**.
  `.tools/n5-reviewed-send-{normal,lost}-{mac,ios}.log`. Temporary fixtures are stopped.
- Data/service: **88 passed, 621 assertions**; TypeScript and Contract pass. Apple PCM
  code is unchanged from N4's 46-check hardware/native audio suite.
- Current corrected evidence: `navigation-n5-reviewed-note-{mac,iphone}.png` and
  `navigation-n5-reviewed-history-mac.png` under `docs/ui-audit/evidence`.
- Hosted reconciliation service deployment finished; authenticated live protocol and
  status checks pass. Fish remains disconnected; budget **10,000**, reserved **0**,
  jobs **0**. No provider credits spent.

All three cumulative reviews are complete and implemented-scope findings are resolved.
N6 proceeds without a user checkpoint. Wide Mac composition, history persistence size,
comparison waveform composition, keyboard/native polish and clean-workspace packaging
remain its concrete scope. Physical acoustic latency and generated-hour quality are
not claimed by these simulator/fixture checks.
