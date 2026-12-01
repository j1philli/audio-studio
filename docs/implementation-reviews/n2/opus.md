# N2 continuous-listening review — Opus

Independent cumulative review of the whole project at the N2 gate. I read
`docs/EXECUTION-ROADMAP.md`, `n1/resolution.md`, `n2/gate.md`, the staged N1 baseline,
`git diff`, the untracked `studio/continuity.test.contract`, `studio/tools/*`, the N2
captures and `.tools/navigation-n2-*` logs. I did not read the other N2 reviews. I did
not drive the UI, rebuild native targets, deploy or contact providers, and I changed
no app, service or test code.

Pre-GA backward compatibility is out of scope as directed. Nothing below asks for
migrations or legacy APIs. The `legacy*` routes are already present and I do not
treat them as a requirement.

**Snapshot caveat.** The working tree changed during this review (00:25–00:38 CST).
`studio/app.contract`, `studio/app.ts` and `AudioEngine.swift` were edited after the
gate's evidence was captured. Since then the code gained a `parkPlayback` preview path,
an `editReady` transport prop, a per-path normalization lock, a different `restoreScore`
rule and `navigationSplit="none"` on Shows. I reviewed the current tree. Where a finding
applies only to the gate snapshot or only to the in-flight edits, I say so.

## Checks I ran (read-only)

| Check | Result |
|---|---|
| `bun test service` | 62 pass / 0 fail / 395 assertions (matches N1) |
| `bunx tsc --noEmit` | **fails**: `studio/app.ts(343)` `parkPlayback` has implicit `any` binding/params. The generated `app.contract.d.ts` lacks the new source because the contract does not compile (next row). |
| Contract compile (`.tools/navigation-n2-reviewed-compile.log`, 00:36) | **error** `syntax-missing-prop`: `ListeningBar` needs `editReady` at `app.contract:1796` |
| N2 logs | continuity passes on Mac and iOS. Main suites: Mac 23/23, iOS 22/23 (range button under keyboard; the isolated rerun passes). The cold-link test fails in the default run as expected without `--url`. `--playback` audio checks pass. |

## Verdict

**N2 is not ready to close.** The design direction is right: one transport outside the
routes, with route columns inset by measured height. Removing the pause-on-browse
side effects is also correct. But there are four blockers:

- The current source does not compile or type-check.
- The Mac evidence cited as a "fresh native capture" shows a broken layout.
- The global transport works away from the episode routes but reports nothing there.
- The in-flight preview change ties every preview to live-mix readiness.

None of these is hard to fix. The continuity test is too shallow to have caught them.

---

## N2 blockers

### B1. The current tree does not build: contract compile error and `tsc` failure (High)

- **Evidence:** `.tools/navigation-n2-reviewed-compile.log` (00:36):
  ``ListeningBar` needs `editReady``. The call site is `app.contract:1796`; the prop was
  added at `:2090`. `bunx tsc --noEmit` fails at `studio/app.ts:343` (`parkPlayback`)
  because `app.contract.d.ts` has not been regenerated with the new mutation source.
- **Effect:** none of the gate's checks (continuity, 23-test suites, UIKit back, captures)
  ran against this source. The gate text describes code that no longer exists as tested.
  Examples: Locate no longer only follows; previews now park the native transport first.
- **Fix:** pass `editReady` (see B3 for what it should mean) and regenerate types.
  Then rerun compile, `tsc`, the service suite, continuity on both platforms, both main
  suites and the playback executable. Record the commit or diff hash the logs ran on in
  `gate.md`, so evidence is tied to a source state.

### B2. The cited Mac N2 capture shows a broken wide layout (High)

- **Evidence:** `docs/ui-audit/evidence/navigation-n2-mac.png` (00:20) next to N1
  `navigation-mac.png`:
  - The Shows list takes about 1120 pt of the window.
  - The episode score is squeezed into a column about 45 pt wide, with one word per line
    ("Welc/to/Sign/and…").
  - The global transport spans only the Shows pane, not the episode.
  - The window toolbar's Review/menu items sit over a separate detail column.

  The gate lists this image as N2 evidence without comment. The source has since changed
  Shows from `navigationSplit=(wide ? "260" : "none")` to `"none"` (`app.contract:1269`).
  That looks like a reaction to this, but nothing was recaptured.
- **Effect:** N1 had a usable full-width Mac score with the transport under it. As
  captured, N2 regresses the primary Mac listening surface. N6 owns the *final* wide
  composition; it does not excuse a reading column a few characters wide.
- **Fix:**
  1. Recapture Mac at 1440×1012 after B1.
  2. Add a native assertion that the score/list has a usable width when `wide`
     (`measure("score").width >= 480`, or similar).
  3. Add an assertion that `global-transport` spans the episode content. Its width
     should be ≥ the score width and its left edge ≤ the score's left edge.
  4. If the Shows sidebar is now intentionally dropped on Mac until N6, write that in
     the gate.

### B3. The global transport acts everywhere but reports its results only on episode routes (High, usability)

- **Evidence:** the transport (`app.contract:1795-1796`) shows Fix, Praise, Undo, Redo,
  Play, Stop and ±5 s on Shows, Show, Production, Connection, Export and launch.
  Their results are rendered only inside episode routes:
  - `noteNotice`: `:1340`, `:1374`, `:1496`, `:1514`.
  - `saveError`: `:1358`, `:1478`, `:1506`, `:1577`, `:1631`.
  - `mediaError`: `:1362`, `:1482`.
  - `previewError`: `:1629`, takes only.

  `ListeningBar` (`:2087+`) has no status line.
- **Practical effect:**
  - On Shows, pressing **Fix** while playing saves a note with no confirmation.
  - If capture is refused ("The episode changed. Listen again…", `app.ts:285`), it fails
    silently.
  - If native playback errors, Play flips back to the Play icon with no explanation.
  - On the iPhone Production editor, Undo/Redo in the bar looks like it undoes the draft
    text. It actually undoes the episode's audio edits. The in-flight `aria-label="Undo
    audio edit"` and `editReady` gate partly address this, but `editReady` is not wired
    yet (B1).
- **Fix:**
  1. Add a single status slot inside `ListeningBar` (`role="status"` / `alert`).
     Feed it from `noteNotice`, `saveError` (for transport-initiated saves),
     `mediaError` and `previewError`.
  2. Show Undo/Redo only where `documentReady` and the route belongs to the transport's
     episode (`home`/`performance`/`review`/`takes`). Hide them on library, draft,
     Connection and launch routes.
  3. Disable Fix/Praise/Stop when `not mixReady` or `project.src == ""`. Today `stop`
     is never disabled, and it resets the saved place to 0:00 from any route
     (`:752-759`).

### B4. In-flight preview parking makes every take/note preview depend on the live mix (High, regression in current tree)

- **Evidence:** `beginPreview` (`:838-845`) now pauses the episode and sends
  `parkPlayback`. Native `pause` goes through the shared guard at `LiveAudio.swift:169`:
  `guard request["source"] == source, mix != nil else throw "This episode is still
  preparing."` On failure, `afterPreviewParked` (`:858-859`) sets `previewError` and
  never starts the preview. Without native (`app.ts:344`), `liveBlank` returns
  `ok:false` and previews never start.
- **Practical effect:**
  - Candidate and note previews fail whenever the episode mix is still preparing, for
    example while normalizing a long recording on first open.
  - They also fail when the mix failed to prepare, such as an unavailable or unused
    recording.
  - In any non-native host, they fail every time.
  - On the Review route, the failure is silent because `previewError` is rendered only
    in Takes (`:1629`).

  Before this change, a preview did not need the episode graph. The main-suite test
  "local performance takes preview adopt and undo without a service" passed before this
  change; it has not run since.
- **Fix:**
  1. Treat "nothing prepared / not this source / native unavailable" as already parked.
     Proceed with the preview; there is nothing playing to pause.
  2. Native side: give `pause` its own branch before the source/mix guard. It should
     return `ok:true, playing:false` when no mix is loaded.
  3. Render `previewError` on Review as well (or in the B3 status slot).
  4. Add a test: preview a candidate before `mixReady`, and preview with native
     unavailable.

---

## Other current defects

### D1. Leaving Takes/Review during a preview can leave Fix/Praise disabled everywhere (Medium)

The preview `<audio>` mounts only when `top(nav).name` is `takes` or `review`
(`:1240-1241`). Back unmounts it. Nothing resets `previewPlaying` on that path unless
the host emits `pause`/`ended` on unmount. The global bar passes
`reviewReady=(not previewPlaying)` (`:1796`), so Fix/Praise stay disabled on every route.
They have no label explaining why, and the episode stays paused. Only Play, Stop, Locate
or opening Review/Takes clears it.

**Fix:**
- Add `task stopPreviewOffRoute when previewPlaying and top(nav).name != "takes" and top(nav).name != "review"`
  that sets `previewPlaying=false` and `previewId=""`.
- Add a native test: preview a take → Back → `expect state previewPlaying == false` and
  Fix enabled.

(Exact parked return is N4. This finding is only about the stuck-disabled state.)

### D2. The transport label does not name what is actually audible (Medium)

The label is `project.episode` (`:1796`, `:2093`). It does not distinguish:

- **Previewing a take/note.** The episode is paused and a different file is audible; the
  bar still says "The first listen" with a Play icon.
- **A pending route switch.** You browse to episode B while A plays; until
  `afterRouteOpen`, the B screen shows "Open episode" while A keeps playing. That label
  is correct, but it is not stated as "A — still playing".
- **Ambiguous names.** Two shows with the same episode title look identical.

Play's accessible name is just "Play"/"Pause" (`:2120`), so VoiceOver on Shows does not
say what will play.

**Fix:**
- Label as `${showName} · ${episode}` plus a state word: Playing, Paused, Preparing,
  Error, or "Previewing take N — episode paused".
- Make the button `aria-label` `Play ${episode}`.
- Give the container `role="toolbar"` and `aria-label="Episode transport"`.

N4 owns full audition ownership. This interim labeling is cheap and keeps the N2 claim
("names the current episode") honest while previews exist.

### D3. Locate vs `restoreScore` race when paused (Medium, needs a test)

`showPlayhead` (`:682-689`) follows `episodeURL` and bumps `revealRequest`. The URL change
re-keys `restoreScore` (`:368`). When paused, that task scrolls instantly to the saved
reading anchor (`:371-372`). Both tasks are `after(1, …)` with no defined order. Locate
from Shows while paused can therefore land on the old reading anchor instead of the
playhead. The gate claims both behaviors ("Locate keeps…"; "paused score returns restore
its reading anchor"); they conflict exactly on this path. Separately, when `playingPassage`
is empty (between passages, or at the end as in the iPhone capture "0:22 / 0:22"), Locate
does nothing visible.

**Fix:**
- Set a `locating` flag in `showPlayhead` and skip `restoreScore` once when it is set.
- Reveal the nearest preceding passage when between passages.
- Test: paused, scroll score away, go to Shows, Locate → the playing passage is visible
  and `scoreKey` updates.

### D4. Normalization serialization assumes one engine; the module's `lazy var` does not guarantee it (Medium)

`StudioAudio.swift:11-12` creates `engine` and `live` as Swift `lazy var`s. Those are not
thread-safe. `later` touches `live` (and therefore `engine`) on the caller's thread and
`engine` on `worker`. If the first live request and the first render/export arrive
concurrently, two `StudioAudioEngine`s can be created with separate
`normalizationLocks`. That is the exact first-use race N2 claims to close. Both instances
also write the same deterministic `<digest>.partial.wav` (`AudioEngine.swift:41`).

The 12-way executable test uses a single engine, so it cannot detect this. It also has no
negative control showing that it failed before the lock existed.

**Fix:**
- Initialize `engine` and `live` eagerly in the module initializer, or under a lock.
- Make the temporary name unique (`UUID`).
- Publish with `replaceItemAt`/`link`, so a concurrent normalizer never shares a
  partial file.
- Optional: run the test once with the lock disabled to prove it detects the race.

A smaller point: the per-path lock dictionary only grows. That is harmless at the
2000-clip limit; just note it.

### D5. Export now renders while live playback runs; underrun impact is untested (Medium)

Opening Export no longer pauses. `renderMix(..., top(nav).name == "export")` (`:449`)
renders the whole episode on `worker` while the live producer streams. The `--playback`
check is a short run with no concurrent render. On iPhone, a long render competing with
the `userInteractive` producer is the most likely source of the first real underruns.

**Fix:** add an executable check that plays while `engine.render` processes a
multi-minute spec, and assert `underruns == 0`. Alternatively, lower the export render
QoS to `.utility` explicitly.

### D6. The bottom inset is applied to the modal Export sheet, and nothing hides the transport under the keyboard (Medium/Low)

- Every route column gets `bottom=transportHeight`, including Export, which is
  `navigationPresentation="modal"` (`:1752`). On iPhone the sheet covers the root
  transport. The sheet then keeps a dead strip of about 100–156 pt at its bottom. No N2
  Export capture exists to show otherwise.
- While the keyboard is up, the transport (100–156 pt) and the new Done accessory both
  sit above the keyboard. That leaves very little editing space in the Production script
  editor or a Review comment on iPhone. The iOS range-button failure is a symptom of this.

**Fix:**
- Use `bottom=0` for modal entries.
- When `viewport.keyboardHeight > 0`, hide the transport and set the inset to 0 (or
  collapse the bar to one line).
- Recapture iPhone Export and keyboard states.

### D7. Undo/Redo/Restore bypass the missing-recording guard (Medium, carried from N1)

The N1 resolution says "Block ordinary edits when an active recording is missing".
`historyStep` and `historyRestore` (`app.ts:315-318`) check the source but never call
`validateAssets`. All other edits go through `edit()` (`:43`), which does. With Undo now
in a global bar that is visible on the "Open episode" unavailable screen (`:1243`),
this is easy to reach.

**Fix:** call `validateAssets` on the *resulting* project in both functions, or
deliberately allow history steps and state that in the resolution. Also gate the buttons
on `documentReady` (B3).

### D8. The tests do not check what the gate claims (Medium, test quality)

`continuity.test.contract` checks only `state paused == false` and
`tree has "global-transport"`. The tree check is always true now that the bar is unconditional.

It does not check:
- That the position advances. Assert that `at` increases with `clock +N real` on
  Shows/Review.
- The `transport-target` label text.
- That Export and Takes do not pause, which are claimed changes.
- That Locate keeps Arrange, focus and range.
- That selecting a *different* episode pauses and relabels.
- That Undo/Fix are hidden or disabled on library routes.

Other gaps:
- `dismiss-keyboard` (the actual iPhone fix) is never tapped. The main test uses `key
  "Enter"`, and a decimal pad has no Return key.
- `studio/tools/range-keyboard.test.contract` duplicates the main-suite test verbatim.
  Delete it, or say it is a temporary rerun file.
- The UIKit back-gesture evidence is manual. That is acceptable for a settled-state
  claim, as the gate states.

### D9. Measurement key misses some causes of transport resize (Low)

`sizeTransport` is keyed on viewport, episode and speaker (`:455`). The bar's height also
changes when:
- the `editReady` buttons appear or disappear (in flight);
- a status slot is added (B3);
- Dynamic Type changes without the boolean flipping.

Route content could then sit under the bar or leave a gap. **Fix:** remeasure on
`editReady`/status changes as well, or let a layout container own the inset instead of a
measured absolute.

---

## Known later gaps (not N2 defects)

- **N3:** a unified passage surface with previous/next context and local Arrange.
- **N4:** single audition ownership and exact parked return. Today a preview pauses the
  episode and never resumes it. The preview element is separate. The gate correctly does
  not claim this.
- **N5:** addressable notes, receipts and history, and Send preflight.
- **N6:** wide Mac library/score/detail composition, menus, keyboard support and broad
  accessibility. B2 is a regression *below* the N1 baseline, not N6 polish.
- **Production roadmap (unchanged):** providers/MCP subscription and keys, cloud/offline
  sync and conflict audition, pronunciation/music, and 30–60-minute workflows. Public
  Cloudflare ingress remains an open provider/agent milestone item. No provider calls
  were made during this review.

## Design challenge

A single root transport is the right owner. It still owns too many controls for every
context. The transport should own *what is playing*: target, state, position, play/stop,
±5 s and Locate. It should report its own outcomes in place. Fix/Praise belong to it
because they mark what was heard. Undo/Redo are editing actions; they belong to the
episode surfaces, not to Shows, drafts or Connection.

Measured absolute insets on every route column are fragile. They have already produced
one keyboard collision and probably the modal dead strip. If the framework allows it, a
root column with `flex:1` route content above a fixed transport row would remove the
measurement step.

## Close-out checklist for N2

1. B1: compile, `tsc`, and rerun every gate check against a recorded source state.
2. B2: Mac recapture plus a width assertion.
3. B3/B4/D1: transport status, edit-control gating, preview parking tolerant of an
   unprepared mix, preview reset off-route.
4. D3, D6 and D8: tests for Locate while paused, Export/Takes continuity, label text,
   position advancement and the keyboard Done accessory.
5. D4/D5 can be done with the next native-audio pass. D4 should land before the gate
   claims the first-use race is closed.
