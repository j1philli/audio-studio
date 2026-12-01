# Historical preparation record

These corrections were applied after all three reviews completed. The current status is
in `resolution.md`; the following records their earlier private preparation.

# Prepared N7 corrections — not yet applied to reviewed source

The reviewed 181-file `bd6afd…de93` source remains unchanged while the other two
independent reviews finish. Corrections are prepared directly by the parent in
`.tools/n7-review-fixes`; `.tools/n7-review-fix-files.json` records the 16 affected
files, original hashes and corrected hashes. No new delegate was started for fixes.

A1: retain complete xAI raw / OpenAI PCM until fenced journal completion succeeds;
normalize into unique staging files and publish through ownership guards; clean
inputs only after durable completion. Recovery retains billing reservations and
never calls the provider. Permanent crash-before-commit and file-fencing tests cover
both actual runners; existing complete/partial artifact tests remain green.

A2: add whole-original / whole-proposed A/B with a native seek slider, keeping the
same absolute listening window. Local 20-second comparisons remain useful; distant
moves and long tails are now reachable without accepting first. Tests cover forward
and backward moves plus the full changed passage. Switching between local and whole
scope resets to that scope; switching A/B within it preserves position.

A3: explicit Request again for safely cancelled or definitely rejected tasks only.
Persist a new attempt identity locally before sending, reuse it after lost replies,
retain the old task/receipt, revalidate current credentials and budget, and reject
uncertain or completed tasks. Expose the same operation to scoped generation agents.
Linked speech retries preserve newer choices, repair the selected failed-generation
graph and identify the first actual successful performance. Native task results are
source/id guarded and poll only read-only status. Tests cover cancel, explicit retry,
lost response, exactly one new task/provider call, unchanged audio revision and the
linked-episode recording graph.

Current strict iPhone verification completed with 57 tests passing and 59 largest-text
screens fitting, but **two findings** from authored `overflow-wrap="anywhere"` mean
it is not green. The two styles are removed in the correction copy. The acceptance
coordinator stopped on that strict failure; its later phone and delivery fixtures did
not run. Do not count them as passed.

Private corrected data suite: **222 pass / zero fail / 2,176 assertions**, clean
TypeScript and no new contract warning (`n7-private-current-all-tests.log`,
`n7-private-types.log`, `n7-private-contract.log`). An earlier private test invocation
used the studio directory instead of the project root and missed relative audio/tool
fixtures; it is not successful evidence and was replaced by the complete root run.
No native test has yet verified these corrections. Apply only after the remaining
reviewers have finished the immutable source, then freeze and run affected native
checks plus current strict acceptance before deployment or AppDrop publication.
