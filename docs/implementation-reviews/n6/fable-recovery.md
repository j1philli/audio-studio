# Fable · N6 corrected recovery candidate · independent cumulative review

Candidate: `.tools/n6-recovery3-source.json`, SHA-256
`a5b63f2844fbaff793b280e5a8251ca1b8c5d17854213f194f28c3b0f8bf467a`, 120 files.
Manifest hash and every live file hash verified by me at 17:52, again at 17:58 after my
probes, and again after writing this report (see the end). This report is the only file I
wrote inside the repository. Probes ran from `/tmp/fable-n6r-probe` importing repository
modules read-only. No native build, UI drive, deploy, provider, secret or SDK access.
I read the roadmap, the recovery gate and my own workspace report; no other reviewer's
current report.

Verdict: **the five correctness defects raised at the workspace freeze are fixed in
source and the data/native evidence that exists for them is genuine.** The Mac stack
growth that contaminated every earlier timing is gone: both current Mac timing runs are
flat with a constant stack depth of 3. Two reproducible P2 defects remain in the delivered
recovery workflow (R1, R2 below), both small to fix. iOS structural timing, full suites,
strict iPhone, delivery/recovery fixtures, current captures and the separate-workspace
build are still pending at my cutoff and are not counted.

## What changed since my last review and what I verified

Manifest diff 693d → a5b6: changed `studio/app.ts`, `studio/app.contract`,
`studio/workbench-fixture.ts`, `tools/native_structural_stress.ts`,
`service/native-takes.test.ts`, `service/recording-download.test.ts`; added
`service/activation-repair.test.ts`, `studio/navigation-guards.test.contract`,
`studio/tools/media-repair.test.contract`, `tools/native_media_repair_fixture.ts`.
Model, codec, cache, flight, incremental save, workspace rows, all Swift, all service
runtime and deployment files are byte-identical to 693d, so my earlier codec/cache/
incremental-history measurements and the backend smoke still apply. fb8c → a5b6 differs
only in the fixture runner, as the gate states.

Independently reproduced on this manifest:

| check | result |
| --- | --- |
| `bun test service` | 143 pass, 0 fail, 1,491 assertions |
| `tsc --noEmit` | clean |
| native repair runner logs, Mac and iPhone | 2 immutable audio GETs each, candidate `cached` false → true, paused return, project/review byte-identical |
| guard suite logs (fb8c, app sources identical) | Mac 2/2, iPhone 1/1 + Mac-only skip |
| small control Mac (`n6-recovery3-small-control-macos`) | 20 removes, depth 3 on every edit, settle 588–649 ms, publish 57–103 ms, undo 19 / redo 20 |
| structural Mac (`n6-recovery3-structural-macos`, landed 17:54, read once at 17:58) | 1,950 clips / 451 states, depth 3 on every edit, settle 4.26–4.50 s (median 4.37 s), publish 0.35–0.42 s, undo 469 / redo 470, no diagnostics |

The structural Mac band is now flat where the 693d run rose 4.1 → 6.6 s across the same
20 edits. That confirms the earlier growth was stack accumulation, not editing cost, and
it must not be read the other way either: the constant ~4.3 s per edit on 1,950 clips is
the tracked per-visible payload work (N9 follow-through), measured through automation
and IPC. Codec work for the same edit is tens of milliseconds in Bun.

Correction-by-correction source verification:

- **Authoritative activation under lock.** `studio/app.ts:68-82` resolves current →
  registered archive → fallback inside `withProject`; `repairEpisodeMedia` re-resolves
  after unlocked downloads (`:103-105`). `activation-repair.test.ts` covers both the
  active and archived late-download cases including a durable reopen. Correct.
- **Explicit Repair.** `repairEpisodeMedia` collects every state's assets, downloads only
  `app:/data/<uuid>.wav` job recordings, refuses imported originals with an honest
  message, and never rewrites the document (`:83-106`). The contract shows the button only
  for cached episodes (`app.contract:1782-1787`). Data and native evidence both show
  project and review bytes unchanged. Correct.
- **Original/candidate repair and TakePanel availability.** `candidateFor` downloads a
  known-but-missing take asset (`:158-162`); `buildAudition` original for generated
  episodes routes through it (`:466-473`); `takePanel` stats each take asset (`:311`) and
  is refreshed by `mediaRepaired`, `saved`, `takeAction` and `auditionPlanned`. Correct.
- **Outline.** `outlinePassage` (`app.contract:1047-1058`) pops the outline, goes to the
  episode root on wide and replaces an existing narrow passage. Heavy content mounts only
  for the top wide entry (`:1837`), narrow parents stay mounted. Guard test runs five
  trips with depth 3 asserted each time. Correct.
- **Focus after wide deletion.** `afterSaved` (`:1738-1744`) picks the first clip at or
  after the removed start, else the last clip. Guard asserts `selected == "3"` after
  removing 2. Correct for the tested case; see R4 for an untested entry path.
- **Space / ⌘Z / ⇧⌘Z.** `aria-keyshortcuts` is blanked while `textEditing` (`:2920`,
  `:2953-2955`); `textEditing` tracks `focusin`/`focusout` on ids starting `edit-` and
  every text field has such an id (I checked all 20 inputs/textareas). Exact gives Space
  and Enter on focused checkboxes/buttons to the control, so no double-fire there. Mac
  guard confirms gain unchanged on ⌘Z inside a comment and Space inserting a space.
- **Bounded media checks.** `validateMediaPaths` (`:52-57`) checks 16 at a time with
  `allSettled`, waits for the whole chunk, caches nothing; the 600-asset test asserts
  exactly 16 concurrent stats and detection of a later deletion. Correct.
- **Fixture guards, legacy eviction, package cap.** `workbenchFixture` rejects counts
  outside 2–2,000 and source ranges longer than the bundled asset; `readDocument` no
  longer has the per-read legacy re-decode branch; the preflight shows the 1,000-change
  notice (`:2312-2313`). Correct.

## Implemented-scope defects

### R1 (P2, workflow). After media disappears during a session, the Repair control is unreachable until the user opens a different episode and comes back

Reproduced at data level (`/tmp/fable-n6r-probe/probe.ts`, section S): with the episode
open and its only recording deleted, `setGain` returns "A recording used by this episode
is unavailable… Repair its downloaded audio…", `preparePlayback` returns the matching
listening error, and `validateEpisode` reports `ok:false` *when it is run*. But the
`episodeStatus` resource that gates the unavailable screen with the Repair button is
refreshed only by `hydrateRoute` (`app.contract:477`, which runs only when the route
source differs from the open project) and by the `locationOpened`/`mediaRepaired`
mutations. The `saved` and `audioPrepared` mutations do not refresh it. Returning to the
same episode from Shows (`browseEpisode`) does not trigger `hydrateRoute` either because
the source equals `project.src`. So the error text instructs the user to Repair while no
Repair control is on screen, and the only path to it is opening another episode first.
This is exactly the case iOS creates by purging caches.

Fix (small): have `edit`, `historyStep`, `historyRestore` and `preparePlayback` return a
`code:'missing-media'` alongside the error, and in `afterSaved` / the playback failure
handler `refresh episodeStatus` when that code is present. Add a guard: seed the fixture,
delete the recording file, tap `quieter`, expect `repair-episode-audio` in the tree, tap
it, expect `episodeStatus.ok == true`. The runner in `tools/native_media_repair_fixture.ts`
already has the pieces.

### R2 (P2, robustness). A registered session whose archive file is missing makes the episode permanently unopenable with a raw file error, and Repair cannot help

Probe section C: with `library.sessions` naming `app:/data/session-….json` that no longer
exists, `openProduction`, `activateRoute` and `repairMedia` all return
`"Missing app:/data/session-….json"` (the storage adapter's ENOENT text, not a user
message). `navigationIndex` lists the episode as cached because the session entry exists
(`studio/navigation.ts:16`), so the library keeps offering it. `registeredDocument`
(`app.ts:68-72`) reads the archive unconditionally. There is no "forget this saved
episode" control. The condition is the same class of local-storage loss that R1 and the
Repair feature exist for, and the new activation path extends it to `openProduction`,
which previously could re-download the episode.

Fix (small): in `registeredDocument`, treat ENOENT on the archive as "not registered"
(drop the stale entry from `library.sessions` under the lock, or at least ignore it) so
`openProduction` falls through to a fresh download and `activateRoute` reports "This
episode is no longer saved on this device. Open it from its show to download it again."
Add a data test for the stale entry.

### R3 (P3, workflow). Explicit Repair aborts on the first failed download even when the failure is a history-only recording

Probe section H: current revision uses an adopted take that is present; the original job
recording is only referenced by history and the service answers 404 for it. `repairMedia`
fails with "The recording could not be downloaded", `validateEpisode` still says
unavailable (the original is still referenced by the current revision in this fixture)
and the user has no indication which recording failed or that "Try opening again" may
succeed when only history is incomplete. `repairEpisodeMedia` iterates `assets` in
insertion order (`app.ts:92-97`, `:101`) with no distinction between required and
history-only sources and no partial result.

Fix: download `required` sources first and fail on those; download history-only sources
best-effort and return `ok:true` with a `warning` naming how many revisions cannot be
auditioned. Surface the warning in the repaired notice.

### R4 (P3, untested path). Wide deletion with a `performance` route on top leaves `focusedClip` on the removed clip

`focusedClip` prefers `top(nav).params.clip` (`app.contract:468`). On wide, `pickLine`
keeps a `performance` route on top by `replace` (`:1110-1116`), so a Mac window that was
resized from narrow, or opened by a cold passage link, edits with `performance` on top.
`afterSaved` updates `selected` only (`:1740-1742`); the route still names the removed
clip, so the detail panel targets a clip that no longer exists until the user picks
another. The guard test covers the `home` route only. Not verified natively; inferred
from the contract. Fix: in the wide branch of `afterSaved`, when `top(nav).name ==
"performance"`, `replace` the route with the chosen next id (or `go` to `episodeURL`).

### R5 (P3, guard adequacy)

- The deletion guard asserts only the "next passage" case; removing the last passage
  (fallback to the preceding final one) is untested.
- The Mac shortcut guard checks that ⌘Z inside a comment leaves audio alone but does not
  assert the native text undo happened (comment text reverting). One extra expectation on
  `workspace.markers.0.comment` after the chord would close it.
- The native repair runner drives Mac at 402×874, so the Repair control is exercised only
  in the narrow layout on both hosts. The button lives in the per-entry branch shared by
  both layouts (`:1772-1787`), so risk is low, but the wide unavailable screen has no
  native evidence.
- Narrow Outline replaces only a `performance` entry (`:1055-1057`); from a note,
  revision or history screen it still pushes. Acceptable, but worth one iPhone assertion.

## Design improvements (not blockers)

1. Repair and `openProduction` download recordings one at a time with a single spinner
   and no cancel (`app.ts:101`, `:412`). A long episode is minutes of "Repairing audio…".
   Bounded parallel downloads and an `n/total` line belong with the N9 progress item.
2. `repairEpisodeMedia` stats every asset of every state on each press; fine today, but
   with R3's required-first ordering the history pass could be skipped when the current
   revision is already complete.
3. The 1,000-change notice shows when exactly 1,000 notes are included, which is also the
   case where nothing remains. Showing the actual remaining count is more honest.

## Evidence status

Independently verified by me: manifest and live hashes (three times); data suite and
TypeScript; source reading of all changed files plus the unchanged model/codec/workspace/
Swift/service/deploy files for cumulative context; the native repair logs and result
files on both hosts (request counts, state values, diagnostics, byte-identical project and
review); the guard logs on fb8c with the fb8c → a5b6 diff limited to the fixture runner;
the Mac small-control and structural results read once at cutoff.

Not verified, pending at my cutoff (17:58): iOS structural timing (`…structural-ios`
init logs exist from 17:54, no result); full Mac/iPhone suites and typing runs on this
manifest; strict iPhone accessibility/layout; the four fresh-server Send/recovery
variants; current captures (every `navigation-n6-*.png` is from 17:28–17:29, before both
the fb8c and a5b6 freezes); the separate-workspace build; AppDrop. The old 693d full
suites, strict run, captures and build are historical and not counted. Backend source is
unchanged from the deployed authenticated smoke; I did not re-run it.

## Rehash

Closing verification after writing this report: `.tools/n6-recovery3-source.json` is
`a5b63f2844fbaff793b280e5a8251ca1b8c5d17854213f194f28c3b0f8bf467a`, 120 files, no live
mismatch. See the shell record below the report in the review thread; this file is not
part of the manifest.

N7–N9 remain authorized and unimplemented. Nothing in this candidate pre-empts them.
