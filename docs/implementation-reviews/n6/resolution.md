# N6 cumulative review resolutions

Status: **complete — AppDrop build 9 published**. The current source,
complete native results and final recovery-review resolutions are in
[`release-gate.md`](release-gate.md). The evidence below describes earlier candidates
and is retained as history; it is not the current source fingerprint.


The initial, corrected and final candidate each received independent full-project reviews
from Fable, Astra and Opus. All final reports and completion messages were read. Final
manifest `.tools/n6-final-source.json` contains 111 files; exact manifest digest:
`72eb547ccd231d023e8c79ba559acb1938ba51f82709ae188acd27243677e079`.
No shipping source changed during final review or final native evidence collection.

## Implemented resolutions

| Review concern | Final implementation and evidence |
| --- | --- |
| Repeated cold decode / invalidated write cache | Exact-text single-flight cache and write-through installation; failure ownership and same-size external replacement regressions. |
| History states × clips growth, including splits/removes | Shared content/timing, splice deltas, checkpoint depth at most 49, digest buckets with full equality on collisions, validated ancestry and splices. Structural/mixed/randomized round-trips preserve every branch and reference. |
| Editing retains expanded layouts | Each atomic successful save installs the lazy decoded representation; four-layout LRU applies after edits as well as cold opens. Sustained native edits retain complete history; no history pruning. |
| Source split rounding drift | Split source cut derives from the rounded timeline cut. 500 chained splits round-trip. |
| Opaque/hidden waveform, edited lane omitted | Paths above in-SVG focus tint, explicit changed-clip priority before lane cap, visible focus caret. Current hour captures show Speaker 2 first in both windows. |
| Before/After durations and wrong history context | Both sides use the parent/revision union extent with explicit silence; source-qualified history plans and real app-answer tests. |
| Playback waits for waveform computation | Playback plan and waveform answers separate; waveform geometry cached by immutable project identity. |
| Direction/comment refresh cost | Dedicated queued direction mutation, immutable waveform-row reuse, source/version-qualified comments and final persisted text tests. Native burst backlog is disclosed below. |
| Native long-download response/heap limit | File-body streaming, bounded app-owned staging, UUID/timing preflight, Swift PCM/duration/edge verification, rename only on success; prior frozen caller variants passed interrupted 72 MB native retry on both hosts. |
| Retry truncates retained paid artifact / expired URL | Unique partial publication, reuse completed raw audio after processing failure/restart, remove raw only after success; processing recovery test makes one GET and one mocked paid submission. |
| Wrong draft owner / native selector contrast | Initialized owner and bound callbacks; tests settle the native transition; Last 3/10/All uses readable segmented choices. |
| Native evidence provenance | Manifest checked before final native builds/test/drive commands. Separate-workspace source comparison supplies its direct-build provenance (47/47 studio files). |
| Cards / wide navigation / keyboard | Bordered take/episode/note cards, wide library/score/detail with root toolbar, narrow pushes, native menus and modified shortcuts. Full-keypad manual evidence retained as historical; final strict check is clean. |

## Final evidence collected

- Pinned data gate: 122 tests /1,324 assertions, zero failures; TypeScript clean.
- Independent reviews: Opus 122/1,324 green; Astra and Fable each saw one five-second
  codec timeout under concurrent build load, then isolated codec rerun 8/8 green.
  These failed runs are disclosed rather than erased. Test-only timeout hygiene follows.
- Mac: 51 pass, zero failed, one iPhone-only skip; iPhone functional: 52 pass.
- Strict iPhone: 52 pass, zero failed, zero findings, 54 largest-text screens fit;
  stored work restored on relaunch; full 1,248.2-second report read.
- Two native typing/edit runs: 84 actual edits, 585 retained states each, correct
  final direction/comment/gain/take/position and undo/redo. Synthetic repeated source.
- Mac native Send and lost-response recovery: 1/1 each on the final manifest.
- Current Mac takes/history/note/Arrange and hour-history captures inspected.
- Separate-workspace signed development Mac build passed; fresh generated workspace
  and target used cached registry units. All 47 copied studio files match this freeze.
- Scripted audio checks: 30 PCM/ownership assertions. Not hardware/acoustic evidence.
- Coolify `ylo7bnzazcyeb44hsbsfls25` finished. Public authenticated smoke: 200,
  cap 10,000, reserved 0, jobs 0, Fish disconnected; nonce sessions and rejected review
  behavior verified; all 15 MCP tools and read-only status work. No provider calls.

See `final-gate.md` for exact logs and subsequent evidence. Older freezes/logs stay
historical and are not counted as final-source native results.

## Non-blocking follow-ups carried into N7–N9

- Fable timing tolerance has zero theoretical margin at its bound, but no valid archive
  rejection was reproduced; three randomized 400-operation seeds round-trip within one
  sample. Derive timing consistently and add chained adoption/ripple/split coverage.
- Explicit recovery from a complete-looking corrupt provider download is needed before
  live provider acceptance: retain the artifact, allow re-download without another paid
  submission, and test early-ending bodies. Current retry correctly preserves good data.
- Full-history save work is not incremental. Final structural native timing is required
  to bound the current behavior; incremental encoding and save latency remain follow-up.
- A 21-character iPhone direction burst exceeded one 20-second drain bound before
  settling with correct saved text. This is eventual durability, not an instant-save SLA.
  Coalesce in-flight direction saves and flush at lifecycle boundaries in N7.
- Whole-hour lane ranking, short note envelopes, history summaries, lane filters and
  shortcut discovery can improve. Removed clips' speaker priority is a further A/B polish.
- The fixed download deadline/no Range resume constrains long files on slow links; N9
  needs progress-aware/resumable transfers. Synthetic scale is not live episode quality.
- Ownerless normalization is pre-GA legacy behavior, not a compatibility gate. Token
  rotation already requires restart, clearing in-memory browser sessions; explicit logout
  remains useful. Normalize user-facing error prefixes in connection work.
- N7 providers/assistant/proposals, N8 cloud/offline conflict convergence, and N9 music,
  pronunciation and production quality remain authorized and unfinished. Scratch N7
  prototypes are outside this review and are not shipped or counted as acceptance.

No Fish/OpenAI/xAI credits spent. No vendor changes or feedback. No user approval pause.
