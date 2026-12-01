# N1 implementation review — Opus

2026-11-16 · independent whole-project review at the N1 (document identity) gate · read-only

Scope: Build 8 staged sources plus the N1 working-tree diff (`studio/app.contract`,
`app.ts`, `navigation.ts` [new], `listening.ts`, `model.ts`, `production.ts`,
`app.test.contract`, `service/*.test.ts`, `service/navigation.test.ts` [new]), read against
`docs/EXECUTION-ROADMAP.md` and `docs/ui-audit/ios-navigation-2026-11-16/README.md`. I also
skimmed native audio (`studio/modules/apple/*.swift`) and the service (`service/server.ts`)
for interactions with N1. I wrote this review without reading the other reviewers' files.

Checks I ran (read-only):

- `bun test service`: **57 pass / 0 fail / 363 expect()**, matching the stated baseline.
- `tsc --noEmit -p tsconfig.json`: exit 0.
- A scratch probe in `/tmp/n1review/probe.test.ts`, outside the repo, called `answer()` against
  in-memory storage to confirm D1 and D4 below.

I did not drive the UI, build native targets or contact the live service.

---

## Verdict

Most of the N1 structure is sound. The source-qualified routes, rebuilt
Shows → Show → Episode stacks, per-entry render gating, per-episode view bookmarks and the
server-side `assertSource` guard all work as designed, and the Mac link log is consistent
with the code. **N1 should not be marked complete yet.** One gate criterion has no
implementation (reopening a note), and episodes saved by build 8 can become unreachable
after upgrade. Both are small to fix. The other findings are medium or low severity, or
are objections to the test strategy.

---

## N1 blockers

### B1 — Note, receipt, history, revision, outline, send and range routes are declared but not rendered (High)

- **Evidence.** `studio/app.contract:9-16` declares `note`, `receipt`, `history`, `revision`,
  `export`, `precise`, `outline` and `send`. `follow()` builds parents for `note`, `receipt`
  and `revision` (`app.contract:697`). The view only has branches for `launch|legacy*`,
  `shows`, `show`, `home`, `performance`, `review`, `takes`, `production`, `export` and
  `connection` (`app.contract:1217-1731`; see `grep -n '^        if e.name'`). Nothing in the
  contract navigates to `path("note"…)`. `showReviewMarker` (`:790-792`) uses the
  non-persisted `markerSelected` state together with the plain `review` route.
- **Consequence.** The N1 gate in the navigation README says "reopen a passage/**note** after
  restart". Passages work; notes do not. A cold link or bookmark such as
  `/shows/1/episodes/…/review/3` pushes an entry with no content: native shows an empty
  page, and web shows whatever is underneath. `viewLocation()` (`navigation.ts:14`) accepts
  any suffix under the episode prefix, so if any of these URLs is ever saved as `location`,
  launch restores the user to a blank screen.
- **Fix.** Either (a) for N1, render `note` as the Review screen with
  `markerSelected = e.params.note`, scroll to it, show "This note was deleted" when it is
  missing, and persist it as `location`; or (b) remove `note`, `receipt`, `history`,
  `revision`, `outline`, `send` and `precise` from `routes` until N5, and make
  `viewLocation` reject unknown suffixes. Option (a) is what the gate requires. Add a
  contract test that follows a note link, reloads and expects the note to be focused.

### B2 — Episodes archived by build 8 become unopenable after upgrade (High, confirmed by probe)

- **Evidence.**
  - Build 8 sessions have no `showId`. `navigationIndex` assigns them show `'1'`
    (`navigation.ts:8`: `showId:s.showId||'1'`).
  - When the document is opened, `migrateProject` assigns
    `title==='Signal & Sound' ? '1' : 'on-device'` (`model.ts:24`).
  - `activateRoute` then requires `ownerOf(doc)===show` (`app.ts:103`).
  - The probe used a session titled "Second show" with no `showId`. The index listed it
    under show `1`. `activateRoute('1',…)` returned *"Saved episode identity does not match
    this link."*, and `activateRoute('2'|'on-device',…)` returned *"not on this device"*.
- **Consequence.** After upgrading from build 8, some saved episodes cannot be opened at
  all: any generated episode whose show is not named "Signal & Sound", and any downloaded
  or imported session with a different title. Library taps go through
  `chooseEpisode → browseEpisode → hydrateRoute → activateRoute` and land on the error
  page, and Retry gives the same result. The only way in left is the old Production
  "saved sessions" list (`openSavedSession`, `:1688`), which skips the identity checks (see
  D2). This is the migration case N1 exists to make safe, and the app is already
  published.
- **Fix.** Use a single ownership function for both the index and the document. In
  `navigationIndex`, give legacy sessions `ownerOf(migrated doc)`, or migrate
  `library.sessions` once (read each session file and stamp
  `showId = ownerOf(project, library)`). Also make `migrateProject` and `ownerOf` use the
  same title→show lookup, instead of `'Signal & Sound'` hard-coded in one and
  `library.shows.find(name)` in the other. Add a unit test with a build-8-shaped
  `production.json` and session file for a second show.

---

## Other current defects

### D1 — The passage and takes screens follow mutable `selected`, not the route's `:clip` (Medium)

- **Evidence.** The `performance` view filters `workspace.clips` by `selected`
  (`app.contract:1446-1453`). The header text, edits and takes do the same (`:784`, and
  `setGain(project.src, id…)` uses `selected`). `restoreRouteFocus` copies `params.clip` into
  `selected` once per URL (`:394-397`). Separately, `restoreListeningPlace` sets `selected`
  from that episode's saved state (`:628`). For a cross-episode passage link, both tasks
  fire after activation, and their relative order is not guaranteed.
- **Consequence.** The URL and the content can disagree. A link to `…/episode:B/passage/4`
  can open clip *N* if B's saved `selected` is applied last; the contract test only covers
  a link within the same episode (`app.test.contract`, "episode passage links…"). Any later
  change to `selected` while a passage page is on the stack retargets that page, and the
  next edit then hits a different clip than the one in the URL. This is the
  "identity belongs to the route" property N1 is meant to establish.
- **Fix.** Inside a `performance` or `takes` entry, use `e.params.clip` as the clip
  identity for rendering and for edit arguments. Keep `selected` for the score's focus
  only. Add a test that opens another episode's passage link where that episode's saved
  `selected` differs.

### D2 — Older activation paths skip the N1 identity and missing-audio checks (Medium)

- **Evidence.** `openSession` (`app.ts:241-247`), the saved-session branch of
  `openProduction` (`:219-220`) and `download` (`:376`) call `activateDocument` directly. They
  do not check show identity, and they do not `stat` local assets. `activateRoute`
  (`:96-107`) does both. The Production screen still offers `openSavedSession` (`:1688`), and
  `native-production.test.ts` still uses `openSession`.
- **Consequence.** An episode with missing audio can still become the active document
  through these paths. The route then renders as "ready" and playback fails later with an
  engine error instead of the recovery screen. Two entry points apply different rules.
- **Fix.** Move the checks from `activateRoute` into one `activateSaved(show?, source)`
  helper and call it from `openSession`, `openProduction` and `activateRoute`. Alternatively,
  remove the Production saved-session list now that Shows lists cached episodes.

### D3 — Missing audio in the active episode is never detected (Medium)

- **Evidence.** `activateRoute` returns `ok` immediately when `current.src===source`
  (`app.ts:100`), so the `stat` loop (`:104`) only runs when switching episodes. At cold
  launch, the active document is never validated.
- **Consequence.** The roadmap item "unavailable-source recovery" only covers switching. If
  the active episode's `app:/data/*.wav` is purged or not restored, launch shows a normal
  workspace and playback fails with a generic engine error. There is no "This episode's
  audio is missing" state and no path back to Shows.
- **Fix.** Check asset availability for the active document as well, for example with an
  `available` flag on `project()` or `workspace()`. Gate the episode entry on that flag the
  same way the view already gates on `source`.

### D4 — Show resolution by name picks the wrong show when names are duplicated (Medium-low, confirmed by probe)

- **Evidence.**
  - `navigationIndex` uses `library.shows.find(s=>s.id===ep.showId||s.name===ep.showName)`
    (`navigation.ts:9`). A show with the same name earlier in the list wins over the exact
    id match. In the probe, the episode carried `showId:'3'` and was listed under show `'2'`.
  - `refreshProduction` replaces `episodes` with `remote.episodes` (`app.ts:192`).
    `/v1/library` returns no local `showId` (`service/production.ts:93`), so the mapping that
    `prepareProduction` stored (`:201`) is erased on every refresh.
  - `openProduction` assigns `showId` with a similar first-match rule (`:237`).
    `useCloudShow` intentionally creates same-name local copies (`production.ts:73-77`), so
    duplicate names are a normal state.
- **Consequence.** Episodes can be listed under the wrong show. The same episode can have
  different show ids in the catalogue, in its document and in its URL. A URL built from the
  catalogue then fails `activateRoute` with "Saved episode identity does not match".
- **Fix.** Resolve by exact id first, then by `remoteId === ep.show.id`, and use name only
  as a last resort. Keep the local `showId` when merging remote episodes in
  `refreshProduction`, or have the service return the remote show id and map it through
  `remoteId`.

### D5 — The launch screen has no failure path (Medium)

- **Evidence.** `launch` renders "Opening your workspace…" (`app.contract:1217-1221`). It
  leaves that state only through `bootstrap` or `restoreListeningPlace`. Both require
  `listeningLoadedSource == project.src` and `project.src != ""`, and `restorePlace` also
  needs `workspace.clips.length > 0` (`:382`, `:620`). `project()` falls back to `empty()`
  when it errors (`:418`), for example on corrupt `project.json` or a lock timeout.
- **Consequence.** In build 8, `/` rendered the workspace directly. Now a read error, or a
  `listeningState` read error (corrupt `listening.json` makes `states()` throw), leaves the
  user on a spinner with no message, no retry and no route to Shows. This is a regression
  introduced by the new launch route.
- **Fix.** Add a timeout or error branch on `launch` that offers Shows, Retry and the
  error text. Make `listeningState` fall back to defaults when the file cannot be parsed,
  and make that failure visible.

### D6 — Draft writes on the production route are not tied to the route's draft (Low-medium)

- **Evidence.** The route is `/shows/:show/drafts/:draft`. `draftField`, `castField` and
  `detectSpeakers` write to whatever `library.draft` and `selectedShow` currently are
  (`app.ts:175-177`). The only protection is the client's `inert` flag (`:1611`). Writes are
  queued, and `chooseShow`, `chooseDraft` and `newShow` can reorder the library selection
  between a keystroke and when it is applied.
- **Consequence.** Production drafts do not get the stale-write guarantee that episode
  edits now have. Script text can land in another draft if selection changes from another
  window, from the agent milestone, or through `openDraft` hydration racing typing.
- **Fix.** Pass `(show, draft, draftRevision)` to the draft writes and reject mismatches,
  the same way `assertSource` works for episodes.

### D7 — Direct view-state writes can store one episode's position under another (Low)

- **Evidence.** `rememberListeningPlace` is guarded by
  `listeningLoadedSource == project.src` (`:645`). The direct `saveListening` calls in
  `seek`, `pickLine` and `setView` (`:733`, `:756`, `:789`) are not. Between activation and
  `restoreListeningPlace`, `at`, `selected` and `zoom` still hold the previous episode's
  values while `project.src` already names the new one.
- **Consequence.** A tap in that window saves episode A's position and zoom as episode B's
  bookmark. The window is short, but it is exactly the per-episode state N1 is meant to
  isolate.
- **Fix.** Apply the same `listeningLoadedSource == project.src` guard to those calls, or
  route all saves through `rememberListeningPlace`.

### D8 — The unavailable-episode screen has no next step for cloud-only episodes (Low, UX)

A route to a known remote episode that is ready but not downloaded shows "not on this
device… Open or download it from its show first", with Retry and "Return to current
episode" (`app.contract:1205-1216`). Retry cannot succeed, and there is no Download/Open
action. Offer `openEpisode` when the catalogue lists the episode as
`ready for review` but uncached. `hydrateRoute` also pauses playback (`:390`) even when
activation then fails. The README's "Browsing is not activation" principle suggests pausing
only once activation succeeds.

---

## Objections to the architecture and tests

1. **The stale-write guard checks the client's resource, not the route.** Every write passes
   `project.src` (`app.contract:798-1195`), which is the value the server is about to compare
   it with. Stale-route safety actually comes from view gating on
   `e.params.source == project.src` (`:1256` etc.); `assertSource` only covers the window in
   which the resource is out of date. That is useful, but it is not what "stale route cannot
   act on the newly active document" suggests. Passing `e.params.source` and
   `e.params.clip` makes the intent explicit, survives a future change to the gating, and
   is needed for split views (N6), where two episode-scoped panes can coexist. The updated
   service tests make the same tautological call (`(await answer('project')).src`), so they
   only show that the argument was added. `navigation.test.ts` is the only real guard test.
2. **`derive documentReady` is defined but barely used.** The source/show/workspace check is
   repeated in six `if` branches (`:1205`, `:1256`, `:1443`, `:1464`, `:1536`, `:1703`) as
   well as in `documentReady` (`:380`). Use a single per-entry predicate so the next route
   cannot leave it out.
3. **Two sources of truth for show ownership** (`Session.showId` in the library, and
   `Project.showId` in each document, with separate fallback logic) cause B2 and D4.
   Recommendation: the document is authoritative, the library is a cache that is
   re-derived when an episode is archived, and the migration happens in one place.
4. **Session archives are full document copies on every switch** (`archiveSession`,
   `app.ts:69-75`), and the target's session file is left stale after activation. That is
   acceptable for N1. For N8 (sync/conflict), plan one canonical store per episode rather
   than "active `project.json` plus snapshots", or conflicts will have three copies to
   reconcile.
5. **Test coverage does not match the N1 gate wording.** Missing tests:
   - two episodes activated offline, back and forth, with a contract-level (UI) check of
     both sets of view state;
   - a cross-episode passage link (D1);
   - note reopen after reload (B1);
   - a build-8 library and session migration (B2);
   - missing audio for the active episode (D3);
   - the `openSession` and `openProduction` paths (D2).

   `navigation.test.ts:38` only checks that the default fixture maps to show `1`.
6. **On wide Mac, the passage is a panel, not a route** (`editPassage`, `:774-778`), so
   Back/Forward and the persisted `location` do not include it on Mac. This is acceptable
   to defer to N6, but the N1 gate should say so explicitly rather than implying parity.

---

## Confirmed working (spot-checked)

- Parent reconstruction in `follow()` (`:688-704`) is consistent with
  `.tools/navigation-n1-links.log`, including the shows/show/home stack after recovery.
- Per-entry gating hides edit surfaces for a non-active source. The contract test checks
  this with `expect tree missing "quieter"`.
- The `activateRoute` checks are correct for documents that have `showId`: show/source must
  be in the index, the saved identity must match, local assets are `stat`-ed, and the
  current document is archived only after validation.
- `saveListening` validation and merging defaults per field work. Legacy `listening.json`
  entries upgrade cleanly.
- Native `LiveAudio` rebuilds and stops when the source changes (`LiveAudio.swift:154-165`),
  and source-mismatched transport is refused (`:169`), so a stale transport cannot drive
  another episode's mix.

## Known later roadmap gaps (not defects in N1)

- N2: root transport and audio owner, continuous playback through navigation, and the
  semantics of a cancelled interactive Back.
- N3: unified passage surface, neighbouring context, edge gesture versus Back.
- N4: audition parking and return.
- N5: addressable review, receipts and history, Send preflight, and sheets. If B1 is fixed
  by removing those routes, they move here.
- N6: Mac split/detail routes (objection 6), menus and keyboard.
- Providers/agents (OpenAI, Grok, MCP and Fish subscription discovery), cloud sync and
  conflict audition, pronunciation, music, and cache policy are all still planned.
- The live service's `/health` returns Cloudflare 403/1010. This is already recorded for
  the agent milestone. I did not touch it. The service is unchanged by N1 apart from test
  call signatures.

## Report path

`docs/implementation-reviews/n1/opus.md`
