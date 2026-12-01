# N6 workspace refresh candidate — Opus cumulative review

Candidate: `.tools/n6-workspace-source.json`, SHA-256
`693d69395aac440af4d59a2049b6cf1111f47267ecc73290677e0b09ec37b02a`, 116 files.
At the start I checked the manifest file hash and ran `tools/source_fingerprint.py --manifest`
against the live tree. Both matched. I checked again at the end; see "Rehash".

Scope: the whole project. N5 is staged and N6 is unstaged plus untracked. I read the roadmap,
`workspace-gate.md`, all TypeScript data, model and codec modules (`app.ts`,
`document-*`, `workspace.ts`, `arrangement.ts`, `audition*.ts`, `model.ts`, `navigation.ts`,
`recording-download.ts`), the N6 contract diff and the relevant regions of `app.contract`,
`StudioAudio.swift` (including the new `verifyDownload`), the service media/worker/server
diffs, the timing drivers, the acceptance runner and the historical captures. Following the
brief, I did not read other reviewers' reports for this candidate.

## Verdict

The data layer is correct and fast for this candidate. I confirmed the sibling-save fix
independently (below). One defect matters more than the others. On wide macOS,
**jumping from the outline to a passage pushes a new full-workspace screen onto the
navigation stack every time, and every buried screen stays mounted**. That is a
user-visible Back/performance defect. It also accounts for most of the growth in the
current macOS small-control timing, so that run is not yet a valid control. Fix it and
re-run the timing before anyone reads the macOS settlement numbers as editing cost.

## Findings (implemented scope)

### F1 — Medium-High: outline jumps on wide Mac grow the navigation stack unboundedly; buried workspaces keep rendering

- Code: `studio/app.contract:1028-1031` `outlinePassage` does
  `nav = go(back(nav), path("performance", …, id))`. Per the vendor grammar
  (`contract-grammar.md:1163`), `go` pushes unless that URL is already on the stack. When
  you start on `performance/20`, opening the outline and choosing 21 gives
  `… performance/20, performance/21`. Every later jump adds another entry.
  `app.contract:1731` renders `for e in stack(nav)`. On wide, each `performance` entry
  renders the complete three-column workspace (library, score and inspector, from the
  `["home","performance",…].includes(e.name)` block). `pickLine` (`:1082-1087`) already
  replaces on wide, so the outline path is inconsistent with it.
- Reproduction (from the existing run, nothing new executed): in
  `.tools/n6-workspace-small-control-macos.log` the agent's per-tap `tapped` scan count
  for `remove-clip` rises 1124 → 1663 → 2332 → … → 33595 over 20 iterations, with a
  constant +130 second difference. For `undo`, which is in the transport bar outside the
  stack, it is 201. The view tree in front of the top screen therefore grows with every
  jump. Settlement rises linearly from 611 ms to 2,884 ms on a **100-clip** episode, and
  publication rises from 106 ms to 292 ms. The driver sends `back` only on iOS
  (`tools/native_structural_stress.ts`, the loop's `if(platform==='ios')ops.push('back',…)`),
  so only macOS accumulates.
- User impact: a Mac editor who navigates with the outline or search gets slower with
  every jump. Back steps through N visually identical workspaces. Memory and refresh work
  scale with jump count × episode size.
- Practical fix:
  1. In `outlinePassage`, on wide, behave like `editPassage`/`comparePassage`: set
     `selected = id` and go to `episodeURL`, or `replace` when `top(back(nav))` is
     `performance`. On narrow, `replace` when the screen under the outline is already a
     passage.
  2. Defensively, render buried wide workspace entries as a light placeholder
     (`e.id != top(nav).id`), or gate the score and inspector on the top entry.
  3. Add a native regression: five outline jumps on Mac, then assert the stack depth or
     that one Back returns to the episode.

### F2 — Medium (evidence validity): the macOS small control measures stack growth, not edit cost

- `.tools/n6-workspace-small-control-macos.result.json` names this manifest and is
  internally consistent (20 actual removals, undo 19 / redo 20, no errors). Because of F1,
  though, its median of 1,767 ms and max of 2,884 ms are dominated by edits 2–20 running
  against 2–20 stacked workspaces. Only edit 1 (611 ms settled, 106 ms published) is a
  clean small-project figure. The structural macOS run uses the same driver and inherits
  the same confound at 1,950 clips.
- Independent in-process probe (temporary copy outside the repo, no native code): with
  the `workbenchHistory(60,450,'split',1500)` fixture (1,950 clips, 451 states, 1.24 MB
  archive), each of 20 middle removals took about 1–3 ms to commit, 7–9 ms for
  `prepareEditingSave` (including `JSON.stringify` of the body) and 1–4 ms for
  `buildWorkspaceAsync`. The first build after cold decode took 30 ms. Cold decode took
  222 ms. Undo/redo landed on revisions 469/470. Seconds of native settlement are
  therefore IPC and view work, not the codec.
- Fix: correct F1, or add `back` on macOS too and assert stack depth in the driver. Then
  re-run small and structural. Report per-edit settlement next to stack depth, plus the
  first-edit value. Until then, neither macOS number should be cited.

### F3 — Medium (performance, within "fewer resource refreshes"): every edit still ships about 2.7 MB of mostly unchanged data, and Arrange doubles it

Measured on the same 1,950-clip fixture:
- The `project` resource is 500,646 bytes; 482 KB of that is `segments`. The view never
  reads `project.segments/assets/bins`. Only tests do (`app.test.contract:328-375`,
  `passage.test.contract`). `saved` refreshes it on every edit.
- The compact `workspace` view is 2.18 MB, down from 3.04 MB. Waveform paths are 1.20 MB
  of that (about 618 B per clip), and they are reshipped on every edit even when geometry
  came from the memo.
- A whole-episode `arrangement` is 2.09 MB. Every clip is serialized twice, once in
  `clips` and again inside `lanes[].clips` (`arrangement.ts` `arrangementView`), although
  each mode reads only one of the two.
- Fixes, from cheapest to most effective:
  1. Make `project()` return the header only and move test assertions to
     `workspace.clips`.
  2. Make arrangement lanes carry clip indices, the same pattern just applied to score
     rows.
  3. Split waveform paths into a resource keyed by immutable `(asset bins, source range)`,
     so edits do not reship unchanged envelopes.

  None of these is a correctness blocker. Together they are the most likely route to
  sub-second settlement at 1,950 clips.

### F4 — Low-Medium (N6 roadmap item "native menus and keyboard operations", partially delivered)

The episode actions are an in-window popover (`episode-menu-*`). The only shortcuts are
`aria-keyshortcuts` for Play (Cmd-Shift-Space), Fix, Praise and Locate
(`app.contract:2871-2900`). Undo/Redo (`:2904`) have no Cmd-Z / Shift-Cmd-Z, and plain
Space does not toggle transport. For a Mac audio editor these are the first expected
keys. This is in N6's stated roadmap scope rather than a new requirement. Either deliver
Undo/Redo/Space (plus a menu-bar Edit/Playback group if the host supports one), or record
explicitly that it is deferred.

### F5 — Low: deleting the focused passage leaves the wide inspector dead

After `removeSelected` (`:1436`), `selected` still names the removed clip, so the wide
inspector shows "This passage is no longer in this episode…". Select the next passage, or
the previous one at the end, in `afterSaved` when the focused clip disappears. Narrow
iPhone behavior is acceptable because Back is natural there.

## Checked and found correct

- **Sibling-save collision fix** (`document-codec.ts` `clipRef`): reuse requires
  `clips[known.ref] === known.content` by identity. My probe prepared two sibling saves
  from one document: A (a gain edit, new clip ref) and B (a split, new refs starting at
  the same next ref). It adopted B and committed a project that reused A's frozen segment
  object. The result round-tripped exactly through a fresh `unpackDocument`, the gain was
  0.21 as expected, and all states were equal.
- **Atomic write invalidation** (`app.ts` `writeDocument`): `finally` invalidates the
  read flight whether the write succeeds or throws. The text cache keys on exact file
  text, so a landed-but-errored write is re-read and fully validated. In-flight readers
  re-run through `current()`.
- **Waveform memo**: geometry is memoized only for frozen segments with frozen bins.
  Parsed samples are held in a 32-entry LRU. Mutable inputs bypass the memo
  (`workspace-rows.test.ts`). Score rows map to clip indices correctly; intro and footer
  use index 0.
- **Split** now derives `sourceAt` from the rounded time, which keeps the decoder's
  duration-equality invariant exact. **History A/B** windows clamp correctly, and
  `changedClipIds` drives the focus lanes.
- **Service**: streamed download with a size cap, timeout, `wx` partial and rename.
  Retained `.download` files are reprocessed without re-fetching a possibly expired paid
  URL. ffprobe is bounded and the metadata script uses bounded memory. Session cookies
  are now random server-side tokens rather than the bearer token. `verifyDownload`
  resolves through the `..`-guarded `resolve` and checks format, duration and tail
  readability.
- **Data and type checks**: in a copy outside the repo, `bun test service` gave 136 pass,
  0 fail, 1,440 expects, and `tsc --noEmit` was clean. Both build logs name this manifest.

## Design improvements (not blockers)

- Imported recordings each become a new speaker lane, so the hour fixture shows 58
  multitrack lanes (`navigation-n6-final-hour-history-mac.png`). Let the user assign an
  import to an existing speaker or a single "Imports" lane.
- With Timing selected, Compare takes leaves the Timing tab selected while showing take
  comparison (`navigation-n6-final-takes-mac.png`, historical). Consider switching to
  Performance.
- `historyStep` rewrites the file even when the stack is empty. Return early when
  `next === doc`.

## Future scope (not defects)

Provider/agent work, cloud sync and conflicts, pronunciation and music, cache policy and
MP3/WAV import breadth remain N7–N9, as the roadmap says.

## Evidence status

- Read once: the small control was complete, and both
  `n6-workspace-structural-{macos,ios}.result.json` were absent (the macOS driver log was
  empty). I did not poll after that.
- Every `docs/ui-audit/evidence/navigation-n6-*` capture predates this manifest (latest
  14:58; the manifest is 16:48), so none counts for this candidate.
- Still pending, not run by me: full native suites, strict iPhone, the four isolated
  Send/recovery fixtures, current captures, separate-workspace build and AppDrop. The
  backend media and cookie changes rely on the prior authenticated public smoke, which I
  did not repeat.

## What I independently tested

- Manifest hash and live fingerprint, at the start and the end.
- Data tests and TypeScript in an isolated copy.
- A codec, workspace and timing probe at 1,950 clips / 451 states.
- A sibling-save mixed-object round trip.
- Payload-size measurements.
- Log forensics on the small-control run.

I ran no native builds, drives, deploys or network/provider calls, and wrote nothing
except this report. Temporary files are under `/tmp/opus-n6ws-*`.

## Rehash

At 17:01 the manifest file hashed to `693d69395aac440af4d59a2049b6cf1111f47267ecc73290677e0b09ec37b02a`,
and `source_fingerprint.py --manifest` reported the same value over 116 first-party files
with no mismatches. The source did not change during this review.
