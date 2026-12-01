# N6 cumulative review — Fable

Reviewed fingerprint `3b5d7c1ab3e0a00cc72a5641eb1b103eba8ae49a372bd4523e5cd3d0db9fc479`. I recomputed
SHA-256 for all 97 files in `.tools/n6-polished-source.json`: 0 mismatches, and the sorted-JSON
digest reproduces the gate's fingerprint. I reran `bun test service` (94 pass, 648 expect, 21
files, 7.8 s) and `tsc --noEmit` (clean). I read the whole app (`app.contract` end to end,
`app.ts`, `model.ts`, `document-codec.ts`, `audition-wave.ts`, `takes.ts`, `workspace.ts`,
`review.ts`, `audition.ts`, `navigation.ts`, `listening.ts`, `arrangement.ts`, `production.ts`,
`script.ts`, `workbench-fixture.ts`), the three Swift modules, the service (`server.ts`,
`production.ts`, `takes.ts`, `store.ts`, `worker.ts`, `fish.ts`, `delivery.ts`), every N6 test
file and diff, all N6 logs, the deployment files, the roadmap, the N5 resolution and the six N6
captures. I ran two throwaway Bun probes in `/tmp` against the data layer and the parent's own
scale fixture `.tools/n6-repro-scale.json` (no repository file changed). I did not drive UI,
build, contact any service, read secrets, read other N6 reports, or touch app/service/test files.

## Verdict

N6 is a real step: the authored three-column Mac workspace, native toolbar segments and
pull-down, the virtualized history list, the interned version-3 archive, actual-text cache
checks, envelope strips with focus and cursor, and the common take scale are all implemented and
the frozen focused suites (9 passage, 6 review/history) pass on both hosts. The service, MCP and
hosted deployment are unchanged from N5 and still read correctly.

N6 is **not closable on the current frozen sources**:

| Gate claim | What the evidence says |
|---|---|
| Strict iPhone running | `.tools/n6-verify-ios.log` is still two header lines at 12:27. Not counted. |
| Full Mac running | `.tools/n6-polished-all-mac.log` has finished 4 of 6 files (35 ok, 1 platform skip) and stopped at `# passage.test.contract`. Not counted. |
| 600-clip/501-state scale opens | True, but only after a `navigation` CPU overrun (108 ms of 100 ms) and the host's 250 ms retry. B1 below gives the measured cause and the fix; it is a source change, so N6 needs a new fingerprint and complete reruns. |
| Hour-scale history audition captured | `navigation-n6-hour-history-mac.png` shows eight flat lanes with no envelope strokes although the data layer produces ~94 points per lane for that exact fixture (D1). |

## Blockers

### B1. Scale cold load overruns the turn budget, and every edit at scale re-decodes the whole archive

Measured on the parent's fixture `.tools/n6-repro-scale.json` (1,800,572 bytes, 501 states,
602 interned clip records) in Bun: `JSON.parse` 7.7–8.7 ms, `unpackDocument` 16.8–20.4 ms,
`packDocument`+stringify 9.7–15.5 ms. The native engine recorded 108 ms CPU for the same decode
inside `navigation`, so the native JS path is roughly 4× slower than Bun for this work. Three
compounding causes, all in `studio/app.ts` and `studio/document-codec.ts`:

1. **Concurrent launch reads never share a decode.** `readDocument` (`app.ts:17–33`) caches
   only after a decode completes. At launch, `navigation`, `project`, `workspace`,
   `arrangement`, `takePanel`, `episodeStatus`, `listeningState`, `mix` and `momentWave` all
   call `read()` before any of them finishes (the scale log shows continuations 1–8 issued
   together), so each one parses and unpacks the full 1.8 MB independently.
2. **Every write discards the cache it just produced.** `writeDocument` (`app.ts:35–39`) calls
   `documentReads.delete(storage)` after `packDocument(doc)`. The four resources refreshed by
   `saved` (`project`, `workspace`, `takePanel`, `navigation`, `app.contract:525`) then re-parse
   and re-unpack the archive the app wrote one turn earlier. At 600 clips this is a full
   decode per resource per edit, for data already in memory.
3. **Per-state validation is O(states × clips).** `unpackDocument` (`document-codec.ts:33–35`)
   builds two `Set`s of 600 ids and maps 600 `get` lookups for each of 501 states. Only 3
   distinct ordered clip lists exist in the fixture (probe), yet each state carries and
   validates its own copy. The `states` section is 1,659,950 of the 1,800,572 bytes; interning
   the ordered list drops the file to 324,018 bytes (probe, same content).

Concrete fix, in priority order:

- `app.ts:35–39`: after `atomicWriteFile`, set `documentReads.set(storage,{text,doc})` with the
  string just encoded instead of deleting. The doc object is immutable and already normalized
  (every commit path writes `readDocument`'s normalized doc), so this is safe and removes the
  post-edit re-decode entirely. Add an assertion test in `service/audition-owner.test.ts`: count
  `readFile` decodes across `setGain` followed by `project`/`workspace`/`navigation`.
- `app.ts:17–33`: add an in-flight `WeakMap<Storage,Promise<{text,doc}>>`. If a decode is in
  flight, await it and reuse its result when its `text` equals the freshly read text; otherwise
  decode. This coalesces the launch burst to one decode.
- `document-codec.ts`: intern the ordered clip-reference list (`lists: string[][]`, each state
  stores a list ref). Validate id uniqueness once per distinct list, and validate state
  `parent`/`revision` cheaply. Keep version 3 (pre-GA; the gate says no compatibility gate) or
  bump to 4; `openDocument` already dispatches on `version`.
- Only then add the cooperative yield the gate plans (`unpackDocumentAsync` yielding every ~64
  states). With the three changes above the yield is a safety net, not the fix.
- `app.contract:491`: gate `resource arrangement … when viewMode == "arrange"` exactly like
  `detailArrangement` (`app.contract:597`). Today the whole-episode arrangement (600 clips,
  160-point paths each) is rebuilt on every revision even in Listen and on every non-home route.

Related scaling facts from `.tools/n6-polished-scale-mac.log` that the gate does not mention:
`workspace` and `arrangement` answers exceed the host's 256 KiB keep limit ("too big to keep"),
so a cold relaunch at 600 passages cannot paint the score from the kept answer and waits for a
full rebuild. Reducing the per-clip score path from 160 to ≤64 points (`workspace.ts:24`) would
fit the limit at 600 passages and is visually indistinguishable at the 44 pt row height.

Do not extend the 2,000-clip claim to native until the decode is cooperative: the Bun roundtrip
is 410 ms (`document-codec.test.ts` log), which by the measured 4× ratio is a multi-second,
multi-retry native open.

### B2. Open verification

Both frozen runs must finish and be read in full before any closure, as the gate already says.
Because B1 and D1/D2 are source edits, the final gate also needs a new fingerprint, both full
suites and strict iPhone on that fingerprint, and the two edited test files run on both hosts
first (the N5 process correction).

## Defects in implemented N6 scope

### D1. The whole-revision envelope strip shows no envelope on the Mac (probable focus-fill occlusion)

`navigation-n6-hour-history-mac.png` is cited as hour-scale history-audition evidence. Its eight
lanes are uniform `studio.selection` teal with a white cursor at 0 and no accent strokes. For the
same fixture and plan (`windowPlan(project,0,3600)` through `auditionWavesAsync`) my probe returns
8 lanes, 94–95 points per lane, heights 30–45 of 80 and x from 0.0 to 98.9, in 10 ms. So the data
exists; the render does not show it. In `AuditionStrip` (`app.contract:3013–3020`) the focus
highlight is an absolutely positioned child drawn *before* the in-flow `svg`; on the native host
an absolute sibling can paint above in-flow content, and for a whole-revision window the
highlight spans 100 % of the lane. The iPhone note capture (point note, zero-width highlight)
shows strokes fine, which is consistent with occlusion rather than empty paths.

Fix: make the `svg` absolutely positioned with `inset=0` after the highlight (explicit stacking),
or draw the highlight last with `opacity` so the envelope stays visible under it, and give the
highlight `pointer-events="none"`. Then recapture the hour history on Mac and add
`expect state auditionLanes.0 .path != ""` plus a pixel-level check that the lane region contains
accent pixels to the scale drive. Also assert non-empty paths in `service/audition-wave.test.ts:17`
(it currently only bounds the count at ≤240).

### D2. Neighbor trips and local-timeline selection replace the episode's home visit on wide Mac

`visitPassage` (`app.contract:620–625`) and `chooseLocalClip` (`app.contract:626–632`) always do
`nav = replace(nav, path("performance", …))`. Per `vendor/exact/docs/contract-grammar.md:1160`,
`replace` swaps the *top* visit. In the wide layout the top visit is `home` whenever the user has
not pushed a passage, so pressing "Before ·"/"After ·" or tapping a clip in the Timing tab's local
timeline turns `shows → show → home` into `shows → show → passage`. Consequences: Back from the
episode now goes to the show list from a passage URL, `follow()` (`app.contract:963–980`) no
longer finds a `home` entry and rebuilds the stack from Shows on the next link, and the saved
`location` becomes a passage URL. `pickLine` (`app.contract:1053–1065`) already guards this with
`changing = wide and top(nav).name == "performance"`; apply the same guard in both actions
(select and reset `detailLoaded` without touching `nav` when the top is `home`). Cover it in
`passage.test.contract`'s wide test: after `next-passage`/`clip-*` in the local timeline, expect
`nav.tabs.0 .stack.2 .name == "home"` and stack length unchanged.

### D3. Wide "Edit performance" pushes a visually identical screen

`editPassage` (`app.contract:1087–1095`) and `comparePassage` push `performance` even when wide,
where the header shows `project.episode` and the same three columns (`app.contract:1753–1754`).
The user sees a Back chevron appear with no visible change. Narrow needs the push; wide should
select, switch `passageView`/`takesExpanded`, and stay on `home` (consistent with `pickLine`).
The score card's "Edit performance"/"Takes" buttons (`app.contract:2778–2782`) are redundant when
the inspector is beside the score; hide them when `wide`, or relabel to "Timing"/"Takes" that act
on the detail column.

### D4. Wide review/note/history routes lose the episode toolbar

The header's Review button, More pull-down and Listen/Arrange segments render only for `home` and
wide `performance` (`app.contract:1754–1763`). On a wide window with `review`, `note`, `history`
or `revision` on top, the score/arrange column is still visible beside the detail, but the user
cannot switch Listen/Arrange or reach More without going Back. Render the segments and menu for
every episode-scoped route when `wide`, keeping the route-specific items (Send…, note chevrons)
beside them.

### D5. Minor data-layer items

- `document-codec.ts:33` hard-codes `2000`; use `MAX_CLIPS` from `model.ts:10`.
- `unpackDocument` accepts an archive whose `undo` stack contains the cursor state or duplicate
  ids; `stepHistory` tolerates it, but add the `undo`/`redo` malformed cases to
  `service/document-codec.test.ts` since the "preserved" error path only covers a missing clip.
- `readDocument` never caches a document lacking `showId` on any state (`app.ts:29`); pre-GA this
  is fine, but write the normalized document once (in `activateDocument`) so old session
  archives stop paying the library read on every resource.
- `takePanel` recomputes every cached take's envelope on each call (`takes.ts:43`); cheap today,
  but memoize per `(asset.src, sourceStart, sourceEnd, waveSpan)` before N7 adds provider takes.

## Evidence objections

1. `.tools/n6-verify-ios.log` and `.tools/n6-polished-all-mac.log` are incomplete; the gate is
   right not to count them. The 49/50 "initial" results precede the last two source changes and
   cannot stand in for them.
2. `navigation-n6-hour-history-mac.png` does not show what it is cited for (D1). The companion
   drive log `.tools/n6-polished-scale-wave-mac.log` printed `true`, `8`, `3600` but never
   checked a lane path, and the screenshot was taken with `inflight=1`.
3. The scale log is not a clean pass: one `navigation` overrun with retry (gate-acknowledged) and
   two "too big to keep" warnings for `workspace`/`arrangement` (not acknowledged, B1).
4. `service/audition-wave.test.ts:12–19` asserts lane count and the ≤240 bound but not that
   hour-scale lanes contain points, nor that same-speaker clips stay chronological within a lane.
5. `actions.test.contract`'s shortcut test runs only at phone size; there is no wide-window
   keyboard or note/history route test, and the wide Arrange test's `arrangeScroll <= 300` is a
   weak proxy for "lanes stay in view". Add `expect frame "track-Maya"` visibility.
6. `README.md` still advertises "Install the iPhone trial · build 8" (N0) and milestone-1
   wording. No N6 phone build is shared; say so in the resolution rather than letting the README
   imply the link reflects current work.
7. The gate's "2,000-clip/501-state archive roundtrip" is correctly labelled as structural; keep
   it out of any native capacity statement until B1 lands.

## Design feedback

- The Mac composition is the right shape: library, score or arrangement, and detail in one
  window, native segments in the toolbar, one transport. The 1100 pt threshold and 360–560 pt
  inspector leave the score ≥524 pt, which reads well in the captures.
- On iPhone, an 8-lane strip at 44 pt per lane plus captions (~500 pt) pushes the revision's
  label, affected interval and A/B controls below the fold (`app.contract:2176–2191`). Cap lanes
  at 4 with "+N more" or use 24 pt lanes when `not wide`; keep the full set on Mac.
- The keyboard shortcuts (`Meta+Shift+Space/F/P/L`) exist only while the transport is mounted and
  are undiscoverable on Mac without menu items. If Exact exposes application menus, declare them
  there with key equivalents; otherwise list them once in the More pull-down.
- The whole-revision window for an hour-long state gives a 60:00 strip where every clip is one
  bucket wide; the "Around edit · up to 20s" default is the useful view, and the capture should
  lead with it.
- Shortcut `Meta+Shift+F` on macOS is commonly bound by other apps to Find; harmless here, but
  `Meta+Shift+M`/`Meta+Shift+K` ("Mark"/"Keep") would collide with less.

## Native audio, service, MCP and deployment

- Apple PCM engine (`AudioEngine.swift`, `LiveAudio.swift`, `StudioAudio.swift`) is byte-identical
  to N4/N5 per the fingerprint set; no new review findings. A 600-clip whole-revision plan costs
  600 range checks per 1024-frame fill, which is fine.
- Service: unchanged from N5. Credit reservations, idempotent request keys, restart recovery,
  transactional feedback rejection and delivery retirement read correctly. Fish remains
  disconnected; no spend.
- Deployment: `Dockerfile`, `deploy/named-ingress.*` and `deploy/coolify.json` unchanged; the
  ingress still rejects other hostnames. Nothing in N6 touches the hosted service.

## Future scope (not N6 defects)

- N7: Fish subscription/capability discovery, OpenAI and xAI adapters, secure supplied keys,
  durable background tasks, in-app assistant and universal MCP, revision-qualified proposals with
  accept/reject and auto-approval thresholds, activity trail.
- N8: durable project/audio sync, offline edits with apps closed, optimistic concurrency with
  auditionable conflicts and both branches retained, recovery of uncertain paid work.
- N9: pronunciation research/memory, audio evaluation, music discovery with provenance, voice
  cloning by capability, cache policy, 30–60-minute multi-speaker workflows at generated quality
  (the synthetic fixture only proves structure and UI scale), WAV/MP3 and further formats.
- Packaging: an N6 AppDrop share and README refresh once the gate closes.
