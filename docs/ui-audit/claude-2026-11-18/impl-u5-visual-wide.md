# U5 implementation record: one ground, Library/Show/Settings, wide/Mac

Scope: `layout.md` §1 "one ground" and button hierarchy, P0-4 (global button-role styles), P0-5, P1-7, P1-8, P1-9, P1-10, P2-2, P2-3, P2-7 and §5 WP-D; `navigation.md` P1-4 (two navigation systems on wide), P2-6 (Settings pushed into an episode, device storage) and the wide/Mac half of WP4. It builds on U1 (`visit`/`follow`, episode shell) and U2 (`RouteFooter`, header). Line numbers refer to this clone's working tree when the record was written.

## The ground and token system (for every future screen)

`studio/app.tamber` now names roles, not paint. The old `studio.*` names are aliases of the same values, so U3/U4 code that still says `studio.canvas` or `studio.panel` draws the same colours.

| Token | Value | Use |
|---|---|---|
| `ground.page` | #14191b | Every route, sheet and pane: the route `column`, **and** the grouped `list` itself (UIKit's collection view paints its own black grouped ground unless the list says otherwise) |
| `ground.card` | #1d2427 | A grouped list's cards (`section class=GroupedCard`), panels, the inspector |
| `ground.raised` | #293236 | A chip, a well or a take on a card |
| `ground.line` | #39464b | Hairlines |
| `ground.selected` | #304a46 | A chosen row, the focused clip |
| `ink.primary` / `ink.secondary` | #ecf2f1 / #adb9bc | Text on cards (`pair=ground.card`, contrast-checked) |
| `ink.accent` | #82dfc4 | A tinted action row, a symbol in a push row, a live value |
| `ink.warning` | #f6cd87 | A refusal or error line |
| `AccentColor` | #287561 | The tint, and the fill of a filled button (white label) |

Button roles are `style`s at the end of `studio/app.contract` (`:5268-5283`), because a tamber token cannot carry a `buttonStyle`:

- `class=PrimaryAction`: `buttonStyle="filled"`, 44 pt. One per screen, the focal action.
- `class=SecondaryAction`: `buttonStyle="bordered"`, 44 pt. A button that must read as a button beside the primary.
- Destructive: add `destructive=true` (iOS draws it in system red). In a grouped list, a destructive row that does not delete the row itself is `class=RowAction color="-exact-system-red"` (avoids `lower-row-delete-button`).
- `class=RowAction`: a tinted action inside a grouped list (Connect, Create credential, Check again): `ink.accent` text, 44 pt. The platform tint (#287561) is too dark for text on `ground.card`, which is why rows say `ink.accent`.
- `class=GroupedCard` on each `section` of an inset-grouped list.
- A row that pushes is `NavigationRow(title, detail, icon, perform, ident, controlsActive)`; one with a subtitle is `DisclosureRow(...)` (`studio/library-ui.contract:73`, `:106`). Symbols are `ink.accent`, chevrons `-exact-tertiary-label`.
- Refresh: pull to refresh on a list (`refresh=… refreshing=pending(…)`); a header refresh button only when `viewport.width >= 700` (Mac, iPad), with ⌘R. Voices keeps its header refresh on every width, because there it discovers Fish tools rather than reloading rows.
- Empty states: `EmptyState` from `exact:content` in place of the list, with a `PrimaryAction` under it.
- Copy: section footers instead of paragraphs, one or two sentences; no "Current", "Local draft", "MiB", "immutable", "canonical", "receipt" in visible copy (receipts stay as "Job details").

**For U3/U4 adoption.** A new grouped list writes `list … listStyle="inset-grouped" background-color="ground.page"` and `section class=GroupedCard`. The Produce list (`app.contract:3745`) got only the `background-color="ground.page"` attribute from this package; its sections still draw UIKit's own card grey (#1c1c1e), a near match. Adding `class=GroupedCard` to them is U3/U4's one-word change per section. Free-form canvas screens (Draft, Clip, Review, Agents) already stand on `ground.page` through their route attribute.

## What changed

### Grounds (P0-5): `studio/app.contract`
- Every route column's `background-color` (27 lines: the root `main` `:3279`, the placeholder and notfound routes, Library, Show, New show, the episode shell, every sheet, Draft, Storage, Transcription, Pronunciation, Music, Clip mix, Quality, Generation, Voices, Settings, Background work, Providers, Agent connections) is now `ground.page`. Only the attribute value changed on lines outside this package's region.
- Every inset-grouped `list` carries `background-color="ground.page"` (10 lists, including Produce's at `:3745`). Without it UIKit paints the list's grouped ground black over the route's colour (the first after-capture showed this).
- Result: Library, Show, Episode, Settings and its pages, and sheets all stand on one ground. The recorded push sequence has no ground change (see Evidence).

### Library (`:3311-3360`) — P2-7, P1-10, empty states, search
- Header: Settings is the leading item (⌘,), New show the trailing one (⌘N). Refresh moved to pull-to-refresh; on wide windows it is a toolbar button with ⌘R. Search placeholder "Shows and episodes".
- An empty library is an `EmptyState` ("No shows yet") with a filled "Create a show" (`empty-new-show`). A search with no match is an `EmptyState` ("No results").
- "Continue editing" shows only when there is an open episode. The refresh result and errors are their own short sections.
- Rows (`studio/library-ui.contract`): titles in Body, subtitles in Subheadline; a show row has a symbol so both lists align. `catalogSubtitle` (`:21`) gives "Sample episode · 0:22", "In the cloud · download to edit", "Generating · 40%", and for drafts "Script & cast · not generated yet" / "Script & cast · generated" / "Cloud script · copy to edit". "· Current" is gone: the open episode's symbol is `ink.accent` instead (`aria-current` kept).

### Show (`:3361-3411`) — P1-10
- Header: New episode (⌘N); refresh as above; search "Episodes and drafts".
- Episodes, then Drafts (draft rows now say their stage, so "The first listen" under both no longer reads as a duplicate), then "This show" with `NavigationRow`s "Script & cast" (`show-cast`) and "Voices" (`show-voices`), chevrons and symbols matching the other rows.
- No episodes: one line and a tinted "New episode" row (`empty-new-episode`) inside the Episodes card. A cloud-only show says so in that section's footer, in plain words.

### New show sheet (`:3412`)
- The redundant "Show name" header is gone (the placeholder says it), the footer is one sentence.

### Settings (`:5040-5080`) — P1-8, P2-6
- One element serves two routes: `connection` (pushed from Library, large title) and the new `settings` (route `:37`, under `agent`), presented with `navigationPresentation=(e.name == "settings" ? "modal" : "")` and a Done button (`close-settings`, `id="back"`).
- `menuConnection` (`:2455`) opens the sheet when invoked inside the open episode and the push otherwise. Pages opened from the sheet (Providers, Voices, Agent connections, Background work, Storage) push **inside** the sheet, as Exact presents a push over a sheet; Done or a swipe returns to the episode with its stack untouched.
- `episodeSection` (`:2191`) now reads the top-most episode entry below any non-episode route, so the Agents segment stays selected under the sheet and its pushed pages.
- Form: "Server" and "Pairing token" are labelled fields in one row each; Connect and "Download latest generation" (`download`, kept here because every native fixture pairs through it) are tinted rows; results are status lines; one footer sentence. Push rows: Providers & limits, Voices, Agent connections, Background work; "This device › Storage".

### Device storage (`/connection/storage`, route `:39`) — P2-3, P2-6
- New `deviceStorage` route under `connection`; Settings › Storage opens it (`openDeviceStorage`, `:1444`). The episode's ⋯ › Storage & offline files still opens the episode's `storage` route; both draw the same element (`:4494`).
- `retentionStatus`, `exportCache` and `audioCacheStatus` load for either route (`:1419-1436`); the audio-cache usage line and Trim need an open episode and say so otherwise.
- Grouped form: "Downloaded takes" (Last 3 / Last 10 / All segments, unused copies, Free unused downloads in red, Check again), "Audio cache" (Limit picker, In use, Trim audio cache), "Exports kept in the app" (Keep picker, In use, Free older exports). Five paragraphs became three footers. One unit, MB (the values were MiB labelled both ways).

### Providers, Agent connections, Background work, Voices — P1-9
- Slogans removed; content became grouped sections with footers.
- The pairing error is now an inline card with "Check service settings" (`openPairing`, `:2461`), which returns to the Settings it came from (sheet or push) or opens Settings.
- Providers & limits (`:5143`): Provider picker row; API key (Status, Key field, Remove key in red); Spending (Limit, Charged, Held for running work, Save); Background work & receipts row. The cap field loads as `1` or `0.5` rather than `1.000000` (`:1260`); the stored value is unchanged.
- Agent connections (`:5207`): Server address (selectable) with one footer; New connection (Name, Allow generation as a switch, Create credential); Credential ready (Copy, Done); Connections with Revoke.
- Background work (`:5081`): "This episode" generation cards, "Recent work" as `DisclosureRow`s (`background-task-<id>`), Show older work, one footer. The receipt route keeps its body (titled "Job details").
- Voices (`:4932`, "Voice workshop" → "Voices"): Reference recordings as rows (choose, play), Import a recording…; Upload a reference (only once there is something to upload); Create a voice (tool picker, verification sentence, reference picker, fields, Prepare…); Recent work. Every testId kept.

### Wide/Mac — P1-7, P1-4, WP4 (wide half)
- The hand-built "SHOWS" sidebar inside the pushed episode is deleted (was `:3481-3495`, with `workspace-library`, `workspace-browse-shows`, `workspace-prepare`). The episode now has one navigation system: the toolbar's Back/Forward. The score and inspector take the full width.
- The Library keeps `navigationSplit="none"`: a platform split with the episode as its detail would put a sidebar back beside Back (P1-4's option b), and the editor needs the window's width. This is option (a) from `navigation.md` P1-4.

### Episode footers — P2-2 (WP-D's part)
- Both copies of the score/timeline footer lost Import audio / Export (the ⋯ menu and the header Export cover them) and "Live mix · 44.1 kHz stereo" / "Saved revision N" (now `:3514-3518` and `:3621-3625`). "Preparing live audio…" (`mix-status`) shows only while it is true; the provenance line stays as the one credit line. Warnings (save error, clipping, media error) are unchanged.

### Tests (deliberate updates)
- `navigation-model.test.contract`: "Settings opened in an episode is a sheet above it, with its pages inside" (stack `[shows, show, agent, settings]`, then `deviceStorage` pushed inside, Back, Done → the Agents entry keeps id 2 and `episodeSection == "agents"`), and new "Settings from Library is a push, and Storage is the device's". 6 tests.
- `experience.test.contract:203`: `expect enabled "export-mix"` → `"header-export"` (the footer Export is gone).
- `passage.test.contract`: the two wide `expect tree has "workspace-library"` lines are removed (the sidebar is gone; a `missing` assertion would be vacuous for `contract-refs`).

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` | exit 0, no errors; the 2 baseline `tamber-unreachable` warnings only (`u5/contract-build.json`) |
| `tools/native.sh test macos` (full, under the lock) | **81 passed, 0 failed, 3 skipped** across 12 files; exit 0 (`u5/mac-full-1.log`). Baseline 80 + the new navigation-model test |
| `tools/native.sh test ios --sim 60B88DF6…` navigation-model, experience, passage, app, activation-intent | 6 + 13 (1 macOS-only skip) + 10 + 25 + 1 passed (`u5/ios-targeted-1.log`; one `app.test` case, "cloud preparation failures…", missed a tap at the viewport edge in the Draft route on the first run and passed on the rerun of the whole file, 25/25) |
| `bun test service` | 412 pass, 0 fail (`u5/bun-service.log`) |
| `bun x tsc --noEmit` | exit 0 (`u5/tsc.log`) |

**The `tamber-unreachable` warnings.** Not fixed, by decision. `app.tamber`'s is `AccentColor` reaching controls whose host draws the system accent (a disabled prominent button on iOS; sliders, switches and progress on macOS). Any brand tint produces it; removing the tint would cost the brand. `workflow-ui.contract:26`'s is `accent-color` on the section picker `select`; removing it there moves the warning to `ClipTools`' picker (U3) and the cast provider picker (U4), so it is outside this package's region. Both are information, not problems, per Exact's docs.

## Evidence (`.tools/claude-pass/u5/`)

- `before/`: iPhone 18 Pro on the U2 tree before any U5 edit: `ios-library`, `ios-show`, `ios-edit`, `ios-settings`, `ios-providers`, `ios-voices`, `ios-mcp`, `ios-bgwork`, `ios-storage`; strips `row1.png`, `row2.png`. Mac before: U2's `u2/after/mac-*.png` (the same tree) and the audit's `ui/mac-10`, `ui/mac-11` (the sidebar and the centred Library).
- `after/`: the same nine screens (`row1.png`, `row2.png`), plus `ios-settings-sheet.png`, `ios-sheet-providers.png` (a page pushed inside the sheet), `ios-after-sheet.png` (Done returns to Agents), `ios-library-noresults.png` (`row3.png`); the largest Dynamic Type (`ax-*.png`, `ax-row.png`: rows stack title over value, nothing clipped); Mac `mac-1280-*` and `mac-1440-*` with `--chrome platform` (`mac-sheet.png`: Library, Episode with no sidebar, the Settings sheet over Agents with Done, Storage; `mac-sheet2.png`: 1440×960 and 1280×800 timeline, score and inspector at full width). As in U2's captures, the window's right edge runs past this machine's display at about x 1145.
- `rec/rec-push.mp4` + `rec-push.log` (`--timing platform`, `simctl recordVideo`, U1's `drive.sh`/`sheet.sh`): Library → Show → Episode → Back → Back. Sheets `rec-push-show.png`, `rec-push-episode.png`, `rec-back-episode.png`, `rec-back-show.png`: every push and pop slides over the same #14191b ground. `ground-scan.txt`: a 1%-wide strip at the left edge, sampled at 30 fps from the first frame of Library to the end of the drive: 0 black frames; the only off-ground frames are the outgoing Show cards sliding under the parallax during the push and pop. For comparison, U1's `rec1-sections.mp4` (before) has 367 black-ground frames in the same strip (`ground-compare.txt`): Library and Show were black, the episode #14191b.

## Deferred / not done
- Produce's sections still need `class=GroupedCard` (U3/U4), and Draft/Cast/Generate/Timing remain free-form canvas forms (U4/U3's `grouped-form` conversion).
- Other screens should adopt `PrimaryAction` for their focal action (Edit Play, Clip Play/Apply, Draft Generate, Review Send, Agents Ask) — U3/U4's regions.
- A Library/Show platform split on the Mac (P1-7's three-column option) was not adopted, as explained above.
- The mini player can appear on pages pushed inside the Settings sheet while audio is playing (`policy.contract` treats `providers`, `voices` etc. as browser routes). §4 says a sheet shows no transport; the fix is a `policy.contract` rule (U2's file).
- Repo-root fixtures: `tools/native_sync_fixture.ts` taps `refresh-library`, which now exists only on wide windows; on iOS it should pull to refresh or use the wide size. Not a gate.
- URLs at the largest text size break with UIKit's hyphenation ("https://au-"); harmless, but a URL could use a monospaced, non-hyphenating face.

## Files changed
- `studio/app.tamber`
- `studio/app.contract`
- `studio/library-ui.contract`
- `studio/navigation-model.test.contract`
- `studio/experience.test.contract`
- `studio/passage.test.contract`
- `docs/ui-audit/claude-2026-11-18/impl-u5-visual-wide.md` (this file)
- Evidence and scripts under `.tools/claude-pass/u5/` (`cap-ios.sh`, `cap-ios-extra.sh`, `cap-mac.sh`, `row.sh`, `rec/drive.sh`, `rec/sheet.sh`)
