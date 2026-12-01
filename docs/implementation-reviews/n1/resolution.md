# N1 review disposition

Fable, Astra and Opus independently reviewed the cumulative project. Their original
reports remain unchanged. This record tracks implementation fixes and validation.

The user clarified on 2026-11-17 that this is pre-GA and backward compatibility is
not required. Historical-version migrations are therefore not acceptance gates.
Current work must still preserve edits, history, notes and stable document identity.

## Current-behavior fixes

- Removed unimplemented note/receipt/revision/history/range/outline/send declarations.
  Addressable versions will land with their actual N5 screens. Existing history panel
  and review functions remain available. No blank destination is advertised as done.
- Validate the current episode and used assets, including same-source opens. Block
  ordinary edits when an active recording is missing; ignore unused historical assets.
- Use the linked clip for passage/take details and actions. Timing controls stay inert
  until their fields have been loaded for that clip. Split is disabled outside the clip.
- Keep explicit launch URLs ahead of saved bookmarks. Remove global persistence from
  fields now owned by per-episode listening state. Save only after episode restoration.
- Qualify draft/cast/detection/import/selection/preparation requests with expected show
  and draft IDs, checked inside the library lock. Disable native New/Save until owned
  draft hydration completes; surface failed draft links with a route back to Shows.
- Return immutable cloud show IDs in the service list and persist remote-ID ownership.
  Display names no longer decide current cloud episode ownership.
- Reopening the same immutable provider job retains local edits/history. Cached opening
  uses the same validation path. Native import and activation share the project lock.
- Capture review markers under the project lock and build workspace review data using
  the same source identity as the document snapshot.
- Add workspace load error/retry state instead of an endless launch message.
- Update asynchronous native tests to wait for draft opening. Split test explicitly plays
  the passage rather than relying on focus seeking.

## Verification

Service regression checks cover wrong-owner activation, stale source edits, missing
current audio, missing inactive audio, used versus unused assets, delayed draft/cast/
import/preparation requests, remote show name collisions and a genuinely serialized
native import/episode activation race. Per-episode range and view fields are checked.
Both Mac and iPhone passed all 23 main native workflows. The initial combined run
also contained a cold-link test that failed because this SDK's test `reload` drops
its `at` launch line. The independent `studio/tools/cold-link.test.contract` is instead run
with `--url /shows/1/episodes/assets%2Ftrial.wav/passage/4`; it passes on both platforms
while a conflicting passage-3 bookmark is present. No SDK source was changed.

Final service suite: 62 passed, 395 assertions. Type-check passed. Logs:
`.tools/navigation-n1-final-unit.log`, `navigation-n1-final-types.log`,
`navigation-n1-pure-{mac,ios}-tests.log`, `navigation-n1-cold-{mac,ios}-tests.log`.
The pure main-run logs include the invalid-harness 24th test described above;
their 23 main workflows all pass. Subsequent final verification will use the corrected
23-test main file plus the independent URL-launched cold test.

Read-only navigation is deliberate. An initial compatibility catalog write in parallel
read resources caused native lock contention; removing those writes fixes startup.
There is no historical migration acceptance gate.

## Subsequent gates

N2 covers one persistent root transport and continuous navigation. N3/N4 cover unified
passage controls and exact audition return. N5 covers addressed notes/history/receipts
and send/task sheets. N6 covers final desktop composition and broad native/accessibility
checks. Normalization concurrency is carried into the next native audio gate. Public
Cloudflare ingress remains a provider/agent milestone issue. No live generation was
requested during N1 verification and no provider credits were spent.
