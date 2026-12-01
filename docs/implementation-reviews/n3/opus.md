# N3 passage workspace review — Opus

Independent full-project review at the frozen N3 gate. I did not read other reviewers' N3
reports. I did not drive the UI, rebuild apps, deploy, contact providers or change sources.

## Checks I ran (read-only)

- Source identity: `app.contract` `9e4e0845…`, `app.test.contract` `5de677ff…`,
  `passage.test.contract` `313ba0bb…`. These match `.tools/navigation-n3-source.json`
  (aggregate `0c11eb50…`). **Source is frozen as claimed.**
- `bun test service`: **64 pass, 0 fail, 407 expect()**. `tsc --noEmit` exit 0.
- `shasum` of every `navigation-n3-*` capture, and their timestamps against the frozen
  `app.contract` (01:46:50).
- Logs: `navigation-n3-frozen-passage-mac.log` 4/4. `navigation-n3-main-mac.log` 4 passed /
  1 skipped in its continuity tail. **`navigation-n3-verify-ios.log` is still the 2-line
  "about 545 s" preamble. It is not green** and I do not count it.

## Verdict

The architecture is right. There is one passage route. Inline comparison replaces the
separate Takes route. Neighbor trips use `replace`, which keeps Back as a single step.
The drag source is captured at drag start and drags use a local drag scale. The
600-passage fix (Arrange lists only selected/playing text) is a sound fix for a real
problem.

Three things should be fixed before N3 closes:

1. **B1:** the visual evidence for inline comparison shows no comparison.
2. **B2:** on iPhone, typical short passages get no drag handles at the default local zoom.
3. **B3:** zooming in moves the passage out of view.

Tests pass because they inspect state and tap through off-screen controls. They do not
check what the user can see.

## N3 blockers

### B1. "Compare performance takes" produces no visible change; the "settled" capture is the plain passage (High)

- **Evidence:** the hashes match exactly:
  - `navigation-n3-takes-mac-settled.png`, `navigation-n3-takes-mac.png` and
    `navigation-n3-passage-mac.png` are all `416f9c2b…`.
  - `navigation-n3-takes-iphone.png` and `navigation-n3-passage-iphone.png` are both
    `fcd1a54c…`.
- `navigation-n3-takes-settled-mac.log` taps `compare-takes` and advances the clock 600 ms
  (`clock 603 ms · epoch 13`). The screenshot is pixel-identical to the pre-tap frame. On
  iPhone, `capture-ios.log` shows the harness had to scroll from y=1756 to reach
  `close-takes`. So the take panel was below the fold and the reveal had not happened.
- **Code:** the panel is placed last, after the Inspector and the mute row
  (`app.contract:1653`). It depends on `revealPassageTakes` (`:489`), an `after(1)`
  `scrollIntoView`. The captured frames show this scroll did not happen.
- **Gate claim challenged:** the gate calls the phone frame "an animation frame" and points
  to the Mac settled capture as proof. It is not proof. The Mac capture is byte-identical
  to the pre-tap state, so it is not an animation frame at all.
- **Consequence:** the user taps Compare and nothing appears. That is the central N3
  workflow. The native tests (`passage.test.contract:43-66`) assert `takesExpanded` and tap
  `preview-*` / `use-*` by test ID. The harness auto-scrolls to those controls, so the
  tests cannot detect this.
- **Fix:**
  - Render the comparison directly under "This passage" (or replace the Inspector body
    while it is open), not at the page end.
  - Keep reveal as a fallback, not the mechanism.
  - Add a native assertion that `take-count` lies within the visible viewport after the
    tap (a measured frame).
  - Recapture after settle.

### B2. On iPhone, passages shorter than ~5 s get no trim/move handles at default local zoom (High, usability)

- **Code:**
  - Handles render only `if selected and width >= 132` (`:1935`).
  - The default window is `detailBaseSpan = min(30, max(8, len + 6))` (`resetDetail`, `:509`).
  - The plot width on a 402-pt phone is about 402 − 2×16 padding − 5rem (80) gutter ≈ 290 pt
    (`:1595`, `:1615-1619`).
  - Clip width ≈ `len/(len+6) × 290`. That reaches 132 only when `len ≥ ~5.0 s`.
- **Example:** fixture passage 1 (4.936 s) → 4.936/10.936 × 290 ≈ **131 pt: no handles**.
  Most spoken dialogue passages are 2–6 s.
- **Evidence gap:** `navigation-n3-trim-before.png` shows handles, but at a 5.468 s window.
  That is the earlier base span. The gate admits the gesture evidence predates the final
  fixed base span. No frozen-source capture shows a handle on the phone.
  `passage.test.contract:91-105` checks `detailSpan`/`detailWidth` but not that
  `trim-in-handle` exists.
- **Consequence:** drag trim on the phone is unavailable for most passages until the user
  zooms. Zoom is broken by B3. Numeric timing still works, so capability is not lost. The
  "local Arrange with safe gestures" promise is.
- **Fix:**
  - Size the default window from the plot width, for example
    `span = len / (min(0.7, (detailWidth-…)/detailWidth))`. Or make the handle threshold
    proportional (≥ 2×44 + a minimum body).
  - Add native tests that `trim-in-handle`/`trim-out-handle` exist for a 2 s passage at
    402 pt.

### B3. Local zoom anchors on the window's left edge and pushes the passage out of view (Medium-High)

- **Code:** `detailZoomBy` (`:529`) changes only `detailZoom`. `detailStart` stays at
  `focusedStart − 3`.
- **Example:** fixture passage 2 (5.82 s, starts 5.44):
  - Base span 11.82. Zoom ×2 → window 2.44–8.35: the passage's end is cut off, and
    `trim-out-handle` disappears (`:1941` requires `clip.end <= windowEnd`).
  - Zoom ×4 → 2.44–5.40: **the passage is not visible at all**.
- **Contrast:** the episode `zoomBy` (`:~952`) centres on the playhead or the window.
- **Consequence:** combined with B2, a phone user who zooms to get handles loses the
  passage. They must then find "Passage start" or pan blind.
- **Fix:**
  - Zoom about the focused passage centre, or about the playhead if it is in the window.
  - Clamp so the passage stays visible.
  - Add a test: zoom in twice and expect `clip-<focused>` in `detailArrangement.lanes`
    with handles.

## Other current defects

### D1. Closing comparison does not cancel an in-flight preview handoff (Medium)

- `toggleTakes` (`:534`) only sets `previewPlaying = false`. It does not bump
  `transportTicket`, clear `previewIntent`/`previewId`, or call `leavePreview`.
- If the user taps Preview and then "Close take comparison" before `parkPlayback` returns,
  `afterPreviewParked` still matches the ticket and owner (same URL). It sets
  `previewPlaying = true` and sends `previewTake`.
- The result is audio from a panel that is closed. Its Stop button (inside
  TakeWorkbench) is gone; only the transport Stop remains.
- `setPassageView` gets this right by calling `leavePreview()`.
- **Fix:** call `leavePreview()` in `toggleTakes` when `previewPlaying or
  pending(previewParked)`.

### D2. Comparison state leaks across passage visits (Low-Medium)

- `visitPassage` resets `takesExpanded`, but Back, `editPassage` and `pickLine` do not.
- Sequence: Compare on passage A, Back, then Edit passage B. Passage B opens with
  comparison expanded at the page bottom. That loads B's takes and re-arms reveal
  (key `url-request`), even though B was opened for editing.
- **Fix:** reset `takesExpanded = false` in `editPassage`. Alternatively, make comparison a
  route param (`?compare=1`) so it is addressable and restorable. That also helps N5.

### D3. Listen reading order puts the next passage between "This passage" and its controls (Medium, usability)

- Order at `:1631-1643`: Before → This passage → **After · Eli** → PERFORMANCE Maya /
  Compare / Volume / Direction.
- Both `navigation-n3-passage-{mac,iphone}.png` show Eli's text directly above Maya's
  controls. The "After" row is also a bare text button with no chevron or affordance.
- **Fix:** put After below the Inspector, or render before/this/after as one context strip
  with the controls beneath. Give neighbor rows a clear "›" affordance and ideally a
  "play from here" control. Contextual A/B remains N4.

### D4. Hour-scale evidence predates the frozen source, and its Mac capture shows the local plot overflowing (Medium, evidence)

- `navigation-n3-hour-*` logs and `navigation-n3-hour-mac.png` are 01:25–01:33. The frozen
  `app.contract` is 01:46:50. The 600-passage settle is not demonstrated on frozen source.
- In `hour-mac.png` the ruler spacing is ~72 pt/s (51:46→51:48 = 144 pt). That puts the
  12.5 s window at ~900 pt, but the visible plot is ~527 pt (x 489–1016).
- So the selected Speaker 7 clip is cut off at the right edge and its trim-out handle is
  off-screen. The third clip ("3 clips") sits in an empty-looking Speaker 8 lane. The logs
  count `12.5` and `3` from state, not from visible geometry.
- **Fix:** rerun the hour check on frozen source. Assert `detailWidth` equals the visible
  scroll width, recapture, and treat overflow as a failure.

### D5. Mac "Edit" now always leaves the score (Low; objection for N6)

- `editPassage` (`:861`) no longer branches on `wide`. On Mac it pushes the passage route
  even though the wide inspector already shows the same clip beside the score.
- This trades the side-by-side workflow for a push. That is acceptable only if N6 restores
  score + detail. Record it as an explicit N6 requirement so the regression is not
  forgotten.

### D6. Test quality (Medium)

- **Neighbor test** (`passage.test.contract:1-41`): "never move the playhead" is asserted
  only while paused at 0. Nothing checks that playback continues across a neighbor trip.
- **Missing coverage:**
  - drag through `beginLocalDrag` (scale, source binding, one history entry);
  - zoom, pan or "At playhead";
  - handle existence (B2);
  - visible comparison (B1);
  - preview during close (D1).
- **Stale gesture evidence:** the UIKit gesture evidence predates final source by the
  gate's own note.
- **Fix:** add the tests listed above. Keep gesture logs as supporting evidence only.

### D7. Minor

- `busyPreview or busyPreview` duplicated (`:2331`). Harmless; signals a lost
  `pending(previewParked)` term. That term is folded into `busyPreview`, so it is fine.
- Neighbor text uses `slice(0,240)` with no ellipsis.
- `beforeClips` uses `<=` start. With overlapping speakers at identical starts, the two
  clips name each other as "Before".
- `detailArrangement` is fetched whenever the route is `performance`, even in Listen. This
  costs extra work on the hour project for no visible result. Gate it on
  `passageView == "arrange"`.
- `setTiming` (service `app.ts:311` → `model.ts:68`) has no expected-revision/asset guard.
  Source binding prevents cross-episode writes. A drag that overlaps a take adoption or a
  remote change still writes absolute values over newer state. This is pre-existing;
  N5/cloud conflict work should add `expectedRevision`.

## Known future scope (not N3 defects)

- **N4:** single audition engine, exact parked return, contextual A/B with
  before/after pre-roll.
- **N5:** addressable notes/receipts/history, Send preflight, sheets.
- **N6:** wide Mac library/score/detail (see D5), menus, keyboard, accessibility.
- **Roadmap:** providers/agents, cloud/offline conflicts, pronunciation, music.
- **Service:** reported reachable with 15 MCP tools. Fish disconnected; 10,000 cap, zero
  reservations. I did not contact it.

## Design note

The passage page is still a long, vertical form: context, then the inspector, then the
mute row, then the takes. Distinctive audio software would make the passage a single
compact *stage*:

- waveform with before/after tails drawn faintly;
- handles always present;
- takes as stacked lanes over the same time axis you can solo or A/B.

Fixing B1–B3 by putting comparison and handles inside that stage would solve the
blockers and the "generic template" concern together.

## Close-out checklist

1. B1: move comparison into view, add a visibility assertion, recapture settled on both
   platforms.
2. B2/B3: width-aware default span, zoom anchored to the passage, handle-existence tests
   at 402 pt.
3. D1/D2: preview cancel on close; reset comparison on edit.
4. D4: rerun the hour check plus captures on frozen source, with a visible-width assertion.
5. Wait for `navigation-n3-verify-ios.log`'s final report before claiming iPhone green.
