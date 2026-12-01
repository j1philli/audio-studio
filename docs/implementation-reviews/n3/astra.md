# N3 independent cumulative review — Astra

**Recommendation: hold N3 for the two comparison-state defects below.** Neighbor traversal also needs correction for supported overlapping clips. The comparison captures do not establish settled visual usability.

Reviewed the cumulative UI/controller, document/navigation/persistence model, arrangement and review projection, take cache/adoption, native live/render/export audio, service/worker/Fish/MCP, deployment configuration and test coverage. Read the roadmap, N2 resolution and N3 gate; did not read other N3 reviews. No UI driving, native rebuilding, deployment, secrets, provider calls or SDK feedback. Only this report was written.

## N3 blockers

### 1. P1 — Expanded comparison carries another passage’s retake text

**Evidence:** `studio/app.contract:487`, `:542`, `:755–761`, `:861–870`, `:1234–1255`, `:1652–1656`.

`takesExpanded` and `retakeText` are root state. Opening comparison for A initializes A’s text, but Back does not reset either. Opening B with **Edit performance** runs `editPassage`, which only changes selection/panel/navigation. B now automatically renders an expanded TakeWorkbench because `takesExpanded` is still true. Its resource and request target use B’s `focusedClip`, while `retakeText` remains A’s text. The timing/focus reset updates direction and timing, not retake text. The same leak can cross episodes.

**Consequence:** on generated passages, Request retake can queue A’s words for B and reserve credits. The text is editable and visible in the form, but the app has silently paired two different passage identities. This is a current source-ownership regression from moving comparison into a shared passage route, not deferred provider functionality.

**Fix:** key comparison expansion and draft text by episode/passage identity, or close/reset comparison whenever that identity changes. Preserve intentional drafts only under their own identity. Guard submission against a draft-owner mismatch. Add a regression: compare A → Back → edit B, including a second episode with the same clip ID; assert B’s draft/request payload belongs to B without requiring another Compare tap.

### 2. P2 — Closing comparison does not cancel pending preview handoff

**Evidence:** `studio/app.contract:534–536`, `:895–918`, `:1265–1271`, `:1321–1322`, `:1653–1655`.

Preview records the current URL and ticket, then asynchronously parks episode playback. Close comparison merely sets `takesExpanded=false` and `previewPlaying=false`. It neither changes the ticket nor clears intent. If the park reply arrives after Close, all checks in `afterPreviewParked` still pass: source, ticket and URL are unchanged. The callback sets `previewPlaying=true` and requests the candidate. The audio element is mounted for the entire performance route, independent of `takesExpanded`, so the hidden comparison can start playing. The route-leave cleanup does not apply because Close stays on that route.

**Fix:** call the existing cancellation action (`leavePreview`) when closing, and require the comparison owner/intent to remain active before accepting its reply. Test closing while the park reply is delayed, then deliver that reply; playback must remain stopped and comparison closed. This is cancellation of existing functionality, not a demand for N4’s unified audition engine.

## Other N3 defects and acceptance objections

### 3. P2 — Equal-time clips break previous/next traversal

**Evidence:** `studio/app.contract:500–502`, `:1589–1593`, `:1638–1642`; supported duplicate operation at `studio/model.ts:85–89`.

Neighbors are chosen by `start <= focusedStart` and `start > focusedStart`, rather than adjacent indices in a deterministic ordering. A duplicate begins at exactly the original’s time. With the bundled first passage duplicated, a read-only model probe produces: passage 1 → Before 5 / After 2; passage 5 → Before 1 / After 2. Repeated Before toggles between the equal-time pair, while After skips the other member. Neither label describes an actual previous/next relation.

**Fix:** order by start plus a stable tie-breaker, find the focused index, and take index ±1. Alternatively label simultaneous context explicitly and expose traversal through every member. Cover duplicates, aligned imports and more than two equal-start clips.

### 4. Comparison visual evidence is invalid, despite passing control tests

**Evidence:** `docs/implementation-reviews/n3/gate.md:72–75`; `studio/passage.test.contract:44–67`; supplied `navigation-n3-*` PNGs.

I inspected every supplied N3 PNG. `navigation-n3-takes-mac-settled.png`, `navigation-n3-takes-mac.png` and `navigation-n3-passage-mac.png` are byte-for-byte identical (SHA-256 `14aaa757ef1d1647e4665d3e065a0526cd1eccc39052064a33701a12bd877e4b`). They show the passage/inspector, with no candidate cards. The phone takes and passage captures are also identical; the gate already discloses the immediate phone frame caveat, but calling the Mac image settled does not resolve it.

This proves an evidence defect, **not that comparison is absent or broken**. The native tests establish state/control availability and adoption, not a visible settled comparison after the Compare action. Obtain a genuinely settled capture with current/candidate cards visible and check actual reveal geometry without a subsequent driver tap scrolling a target into view. Reconcile the gate’s claim before visual sign-off.

### 5. Default phone Arrange obscures the advertised drag affordance

**Evidence:** `studio/app.contract:512`, `:1613`, `:1936–1943`; `navigation-n3-back-ready.png`; `studio/passage.test.contract:83–105`.

The phone’s initial local window shows Maya selected but no handles. A roughly 284-point plot over 10.936 seconds renders this 4.936-second clip about 128 points wide, below the 132-point handle threshold. The instruction says to drag, but the selected clip is just a selection button until the user discovers zoom. The focused test checks width, span and numeric trim, not handle availability.

This is a usability objection, not data loss: zoom and numeric alternatives exist. Choose an initial zoom that exposes editing handles for the focused passage when feasible, or explicitly prompt “Zoom in to trim” with an action. Keep stable scale after an edit. The mint/blue spoken context is distinctive and readable; the default editing affordance needs the same clarity.

## Other current cumulative defect

### 6. P2 — Successful edits can exceed the native mixer’s clip limit

**Evidence:** `studio/model.ts:76–89`, `:96–101`; `studio/app.ts:312–313`, `:320–327`; `studio/modules/apple/AudioEngine.swift:118–120`.

Split, duplicate and import append clips without enforcing a maximum, while both playback and export reject more than 2,000 clips. A read-only pure-model probe confirms split and duplicate each turn a valid 2,000-clip project into 2,001 clips without error. These edits can be committed successfully and then make the episode unplayable/unexportable until undone or reduced.

**Fix:** enforce the same limit before committing clip-adding operations, with an actionable error and no history mutation, or deliberately raise/support the bound throughout the stack. Add boundary tests for split, duplicate and import. This is a current model/native invariant mismatch, independent of historical compatibility.

## Validation and remaining scope

- All three frozen N3 file hashes match `.tools/navigation-n3-source.json` (gate fingerprint `0c11eb502cc54edabb3b5c366314b70c14e93f46db3a6606b80bbaa35ec7de50`).
- Independently ran `bun test service`: **64 passed, 0 failed, 407 assertions**; `bun run typecheck`: passed. Tests use simulated providers; no paid generation occurred.
- Read the full Mac result: **31 passed, 0 failed, one iOS-only skip**. The focused passage results and synthetic-hour logs support the reported bounded detail: 600 passages, 3 visible clips, 12.5-second window. This does not establish sustained playback of 600 distinct sources or physical-phone performance.
- At the last inspection, `.tools/navigation-n3-verify-ios.log` still contained only its startup estimate and minimized-keyboard notice: **full iPhone verification remains pending, not green**. Parent’s isolated trim/undo and completed/cancelled Back evidence is useful within its stated earlier-geometry limits; I did not repeat device actions.
- Service/MCP review found no additional confirmed N3 blocker. Local MCP integration passes. Accept the supplied deployed-client reachability evidence; do not revive the diagnosed Python-UA 403 or imply Fish is connected. Current deployment status remains supplied evidence, not independently rechecked here.

N4’s single native audition owner, exact parked return and contextual A/B; N5’s addressed review/history/receipts/task sheets; N6’s deliberate wide Mac composition, menus, broader accessibility and view-state polish remain future scope. So do provider/agent/cloud/pronunciation/music completion. The current Mac capture remains a narrow inspector column with substantial unused width, but N6 explicitly owns that composition. No historical migration or old-route compatibility request is part of this review.
