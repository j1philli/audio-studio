# Claude UI pass (2026-11-18 → 2026-11-19): resolution record

This record closes the Claude layout and navigation pass. It supersedes the
[UI and navigation overhaul record](../overhaul-2026-11-18/resolution.md) as the description
of the current interface. That record remains the history of the earlier pass. The
service and repository work done in the same period is recorded separately in the
[architecture resolution](../../architecture-review/claude-2026-11-18/resolution.md).

## What the owner asked for

After the overhaul, the app still felt nested and jumpy. Section switches slid in like
drill-downs, every tap on iPhone navigated somewhere, and screens looked like several
different apps. The owner asked for:
- a fresh review of navigation and transitions, and of layout and placement, measured
  against a "Claude touch" bar;
- implementation of the review;
- a fresh-eyes review of the result, then a polish pass on what that review found.

## From review to implementation

| Step | Document | What it did |
|---|---|---|
| Review | [navigation.md](navigation.md) | Route hierarchy, stack behaviour and recorded transitions. Work packages WP1–WP4. |
| Review | [layout.md](layout.md) | Hierarchy, placement, the button system, grounds and the player spec (§4). Work packages WP-A–WP-D. |
| U1 | [impl-u1-navigation.md](impl-u1-navigation.md) | Episode shell (one route element for the four sections), `visit` vs `follow`, launch without a placeholder |
| U2 | [impl-u2-transport.md](impl-u2-transport.md) | One episode header, one `RouteFooter` transport, `policy.contract`, Mark |
| U3 | [impl-u3-clip.md](impl-u3-clip.md) | Tap selects / Edit opens, the clip screen, four clip tabs, search in the score, wide inspector in place |
| U4 | [impl-u4-review-agents-draft.md](impl-u4-review-agents-draft.md) | Review, the Mark composer, Agents, proposal and job details, Draft, sheet copy |
| U5 | [impl-u5-visual-wide.md](impl-u5-visual-wide.md) | One ground and tokens, button roles, Library/Show/Settings, the Settings sheet, device Storage, no sidebar on wide windows |
| Review | [final-review.md](final-review.md) | Fresh-eyes review of the merged U1–U5 app. Verdict: better, not yet polished. |
| P-A | [impl-pa-polish.md](impl-pa-polish.md) | Player, shell and Mac idioms (final-review P0-1, P0-2, P1-1, P1-2, P1-6, P1-7) |
| P-B | [impl-pb-polish.md](impl-pb-polish.md) | Content screens and consistency (P1-3–P1-5, P1-8–P1-12), stale automation |
| P-C | [impl-pc-polish.md](impl-pc-polish.md) | Timing, the locate glyph, clip trips, developer copy |
| Scopes UI | [impl-tok-scopes.md](impl-tok-scopes.md) | Settings › Agent connections: show and episode access for agent credentials |

U1 and U2 landed one after the other in the main tree, because every later package builds on the shell
and transport they created. U3, U4 and U5 then ran in parallel in separate clones,
using U2's region map to keep their edits apart. P-A, P-B and P-C followed the same
pattern after the final review, and so did the scopes UI.

Each clone's changes were 3-way merged into the main tree file by file with
`git merge-file`, using the clone's starting tree as the base
(`.tools/claude-pass/merge-clone.sh`). `.tools/claude-pass/snapshots.log` records the
tree id at each merge point, from `baseline-after-reviews` through `after-u1`,
`after-u2`, `merged-u3u4u5`, `merged-pa`, `merged-pb`, `merged-pc`, `merged-tok`, `merged-split` and `merged-data`. Full-suite
logs from the merged tree are in `.tools/claude-pass/merged/`.

## Navigation and placement (current app)

| Surface | Visible work | Return behaviour | Playback |
|---|---|---|---|
| Library | Settings (leading, ⌘,), New show (trailing, ⌘N), search "Shows and episodes", Continue editing, shows and episodes. Cloud shows say "In the cloud". Pull to refresh; ⌘R toolbar button on wide windows. Empty states have one action. | Native root | Mini-player only while the episode plays or is paused mid-episode: a capsule on iPhone, a docked bar on wide windows |
| Show | New episode (⌘N), Episodes, Drafts (each says its stage), This show › Script & cast, Voices | Back to Library | Mini-player, same rule |
| Episode shell: Edit, Produce, Review, Agents | Title is the episode. Sections are toolbar segments on Mac, iPad and landscape, and one band with Undo/Redo on iPhone portrait. Trailing items are the same in every section: Script ⇄ Timeline, Undo/Redo, Export, ⋯. The ⋯ menu holds Find in script…, Insert audio…, Follow playback, History, Cloud versions, Repair downloaded audio, Storage and Settings…. | Sections replace one another in place (same entry, no motion). Back goes to the show. | **One full transport in all four sections**: time, scrubber, −5 · Play · +5, Mark ▴, Locate. It keeps the same height in every state. |
| Edit | Script or Timeline. The score's first row is a search field (⌘F). **Tapping a line selects it and moves the playhead.** The selected-clip strip shows Play/Pause · Takes · **Edit**. A long press (iPhone) or right click (Mac) offers Play clip, Edit clip and Takes. On wide windows the score and inspector sit side by side. | Selection never navigates. On iPhone, **Edit** is the only push to the clip. | Full transport; the Mark composer docks above it |
| Clip (iPhone push; wide inspector in place) | Header: speaker, time span, ▲ ▼. Tabs: Performance · Timing · Mix · Takes. Fades and ducking are inline in Mix. | ▲ ▼ replace the clip in place and move the playhead. Back returns to the episode. On wide windows nothing pushes or pops. | Full transport |
| Produce | Selected clip (Open clip, Voice settings), Episode (Script & cast, Voices), Music & pronunciation, Recordings (Add a recording…, Storage) | Tools push over Produce and Back returns to it. Script & cast pushes the linked draft. | Full transport in the section. Pushed tools start as a capsule on iPhone and expand on tap; full on wide windows. |
| Review | Notes (swipe to delete, ▶ plays what was heard), Sent, Checks & history (Audio checks, Transcript, History, Cloud versions). **Send** is in the toolbar on wide windows and a full-width button on iPhone portrait. | Note, Sent, History and Version push and keep Review as their parent. After a send, the app returns to Review. | Full transport with Mark |
| Agents | Proposal cards, each with its origin; a docked composer ("Ask for an edit…"); Agent settings menu (Agent connections, Approval rules, Background work, Transcript) | Proposal and job details push. Agent connections opens the Settings sheet at that page. | Full transport; proposal detail uses a scope picker plus one Before \| After pair |
| Draft | Script · Cast · Generate. The header shows Next, then Generate. Generate has a "Before you generate" checklist. On wide windows the segments sit in the toolbar. | Back to its show | Mini-player rule |
| Settings | Status row (Connected · N shows, or Not connected), Server, Pairing token, Connect/Reconnect; Providers & limits, Voices, Agent connections, Background work, This device › Storage | **A sheet over the episode** (⋯ › Settings…, ⌘, from any route on Mac/iPad, Agents › Agent connections) with its pages pushed inside it. Done returns to the untouched episode. From Library it is a push. | No player on Settings, Providers or Agent connections; no ▶ on the keyboard bar |
| Sheets | New show, Add a recording, Export, Send 1 note, Approval rules, Select by time, New connection | Cancel or the primary action closes the sheet | None |

Players outside the shell follow `studio/policy.contract`. With the keyboard up, the
transport hides. The keyboard bar shows Play/Pause only where the full transport would
stand.

## Resolved findings

### Navigation model
- **Sections switch in place** (navigation P0-1, P2-1; layout P1-11). The four sections are
  one route element. `openSection` replaces the entry, keeping its id. Recorded drives show
  no slide, and the navigation bar stays the same (U1, U2).
- **No teleports** (navigation P0-2, P2-3). In-app forward moves use `visit`, which pushes
  over the invoker. `follow` is kept for native Back, launch restore and cross-document opens.
  The `actions` route is gone (U1).
- **Launch** (navigation P1-2). There is no placeholder route and no light first frame.
  Restore is one push from Library (U1; see remaining gaps).
- **One motion per action** (navigation P1-1). The Outline sheet is replaced by search in the
  score (U3). Send and resolve return to Review instead of pushing a receipt (P-B).
- **Wide windows have one navigation system** (navigation P1-3, P1-4; layout P1-7). The clip
  inspector changes in place, and the in-episode SHOWS sidebar is deleted (U3, U5).
- **Settings is app-level** (navigation P2-6; final-review P1-1). It is a sheet over the
  episode, reachable from ⋯, ⌘, on every route, and Agents › Agent connections. It has a
  device-level Storage page (U5, P-A).

### Episode shell and transport
- **One header.** The four sections share the same title and trailing items. The editing
  toolbar band and the score caption row are gone (layout P0-1, P1-11; U2).
- **One transport in the episode.** There is a fixed-height full bar in every section,
  including Produce and Agents, with Mark, Locate and Stop preview. Stop was removed
  (layout P0-3, P1-12; final-review P1-2; U2, P-A).
- **Accessibility text sizes.** The transport stacks into two rows, glyphs are capped and the
  capsule grows. No overlap from root size 14 to 53 (final-review P0-1; P-A).
- **No player where nothing plays.** Settings pages and secret fields have no transport or
  keyboard ▶. Wide windows never use the capsule (final-review P1-2; P-A).
- **Mark.** One button marks a Fix, and Mark ▴ offers Praise. A short "Fix marked" notice
  appears in the transport and clears after 2 s or on a section change. Marks made on a
  selected clip anchor to that clip, and "Timeline moment" is never shown (layout P1-5;
  final-review P1-5, P1-6; U2, U4, P-A, P-B).

### Clip and script
- **Tap selects, Edit opens** (layout P0-2). This works the same on every width, landscape
  iPhone included. The strip appears in short windows too, and Passage has a context menu
  (U3; final-review P0-2, P-A).
- **Clip screen.** The identity appears once, ▲ ▼ are in the header, and the four tabs are
  peers. Timing shows milliseconds with Apply/Revert only while a value has changed. Mix
  has fades and ducking inline (layout P1-1, P1-2; navigation P2-2, P2-4; U3).
- **Next/previous.** The playhead follows the new clip and the pane never blanks
  (final-review P2; P-C).
- **Timing.** The move handle is transparent and the whole clip body is the drag target.
  Times read "0:00.0". Toolbar glyphs have tooltips. Wide windows have no duplicate
  mini-timeline (final-review P2; P-C).
- **Locate.** One glyph everywhere, replacing the GPS arrow (P-A, P-C).

### Review, Agents and Draft
- **Review** (layout P1-4). It leads with notes and uses plain-language footers. Send is
  the one filled action. Checks are chevron rows (U4).
- **Send and Sent** (final-review P1-4). Notes read "Fix · Maya · 0:00 — …". Times are local
  ("Nov 19 at 6:43 AM"); take hashes stay in the agent package. Cancel puts notes back, and a
  successful send returns to Review (P-B).
- **Agents** (layout P1-3; final-review P1-10). A thread of proposal cards with a docked
  composer. Each proposal appears once, with its origin. One card style. The keyboard is
  dismissed after an ask (U4, P-B).
- **Proposal detail** (final-review P1-11). A scope picker (Around the change | Whole
  episode) plus one Before | After pair. Each change has a single Play (P-B).
- **Draft** (layout P1-6). The stray loading line is fixed. There is one show-name row,
  Next/Generate, and a checklist that links to where each step can be finished (U4).
- **One name per destination** (final-review P1-12): Voice settings, Voices, Storage,
  History, Pronunciation, Music, Audio checks, Transcript (P-A, P-B).
- **Agent credentials can be limited** to selected shows and episodes from Settings ›
  Agent connections › New connection… (scopes UI).

### Visual system, wide and Mac
- **One ground** (layout P0-5; final-review P1-3). Every route, sheet and list stands on
  `ground.page`. Grouped cards are `ground.card` through the tamber role
  `secondary-grouped-background`. The shell's content column no longer changes colour on
  iPhone (U5, P-B).
- **One surface per group on the Mac** (final-review P1-8). `HostCard` is transparent where
  AppKit draws its own row cards (P-B).
- **Button roles** (layout P0-4). `PrimaryAction`, `SecondaryAction`, `RowAction`,
  `GroupedCard` and `HostCard` live in `studio/roles.contract` and are used across Review,
  Agents, Proposal, Draft, Produce and Mix (U5, P-B).
- **Library, Show, Settings and subpages** (layout P1-8–P1-10, P2-7). Grouped forms with
  labelled fields and one-sentence footers; slogans are removed. Connection errors are plain
  sentences in `ink.warning` (U5; final-review P1-9, P-B).
- **Mac composer** (final-review P1-7). On wide windows the composer docks under the score
  pane instead of floating across the split (P-A).

### Polish and copy
- Developer and provider copy is removed or hidden. Provenance sits behind "About this
  audio". Other examples: "Retakes need a generated episode.", "Uses your AI spending
  limit." and "$0.00" (final-review P2; P-B, P-C).
- Mix: the level curve is captioned, "Peak" replaces "Loudest point", and the button roles
  are applied (P-B).
- The strip is a fixed width (Takes is always shown), and its Play turns to Pause whenever
  that clip is playing (P-A, P-C).
- Only one Done shows when the composer and keyboard are both up (P-A).
- Stale automation ids in `tools/` were updated. The review, uncertain, agent and generation
  fixtures were rerun (P-B).

## Remaining known gaps

These were reported as not done or deferred and were **not** resolved by a later package.
Each was checked against the later records and, where noted, against the source.

**Navigation**
- Launch restore is one animated push from Library after the first frame, not a direct
  landing (U1). Relaunching with saved storage opens the editor, which breaks the second
  drive of `tools/native_generation_fixture.ts` (P-B).
- Creating a show still dismisses the New show sheet and pushes the show in one
  assignment (`afterCatalogShowCreated`; U3, confirmed in source).
- A cross-episode open still shows the generic "Open episode / Opening the linked
  episode…" placeholder (navigation P2-5; U1, confirmed in source).

**Player and Mark**
- Praise is on the Mark ▴ pull-down, not a long press, because Exact allows `contextmenu`
  only on custom buttons. Whether ⌘⇧P works while the menu is closed was not verified (U2).
- The strip's Play is icon-only; it is labelled "Play Eli's clip" for VoiceOver (P-A).
- The mini-player does not distinguish the sample "The first listen" from a draft with the
  same title (P-A).
- The Voices page is still in `browserTransportRoute`. When it is opened inside the
  Settings sheet, it may show the mini-player while audio plays. Only Settings, Providers
  and Agent connections are verified to have no player.
- The Mark composer does not take focus automatically. This is deliberate, so the keyboard
  never covers listening (U4).

**Clip, Mix and Timing**
- Mix keeps its 50 / 75 / 100 % presets beside the slider, because six test files and
  `native_stress.ts` press them (P-B). Mix's own Locate button remains; only its glyph
  changed (P-C).
- On first entry, Mix shows "Loading this clip's fades…" for about 100 ms (U3).
- The Timeline view sometimes reopens scrolled a few points into its toolbar (U3).
- Remove clip has no confirmation dialog. Undo is the recovery (U3, by design).
- The locate glyph `text.line.first.and.arrowtriangle.forward` reads a little like a list
  icon. A ⋯ menu item may be a better home (P-C).

**Content**
- Cast "Voice ID" is still a text field. A picker of the show's Voices needs a data
  source (U4, P-B).
- The proposal and history audition strip still shows "… window · source peak envelopes"
  (P-B, confirmed in source).
- On iPhone, the Approval rule labels push their value onto a second line (U4; not
  revisited).
- Pull to refresh is not available on Agents or Draft, so refresh is a button or row (U4).
- The sample's provenance text and the service's "Generated through …" strings
  (`service/worker.ts`, `service/providers/jobs.ts`) are unchanged. They are only shown
  behind "About this audio" (P-B, P-C).

**Mac and accessibility**
- Settings is a sheet, not its own window, because Exact has no window presentation. A
  Library/Show split view was not adopted (U5, P-A, P-B).
- The Mac draws `buttonStyle="filled"` as a grey bordered button, and the Server field
  truncates without an ellipsis. Both are host behaviour (P-B).
- Some Mac behaviour is unproven in captures, because the driver neither hovers nor
  right-clicks natively: the hover wash and cursor, `title` tooltips, and the right-click
  NSMenu (P-A, P-C).
- At AX5 the ClipTools picker hyphenates "Perfor-mance", and URLs hyphenate at the largest
  size (P-A, U5).
- No automated accessibility-size layout test exists: the test grammar cannot set the root
  font size. Accessibility sizes are covered by recorded agent drives with `layout` (P-A).

**Automation**
- The sync, stress, structural-stress, real-hour and music fixtures had their ids updated
  but were not rerun (P-B).
- Two full-suite runs each had one failure that passed when the file was rerun alone. On
  iOS, `quality.test.contract` reported "the app never opened its agent socket" on a
  relaunch. On macOS, an `app.test` case tapped `history-0` while a request was still in
  flight (P-C). Watch for these as flakes.

## Validation

Final counts on the merged tree:

| Gate | Result |
|---|---|
| `tools/native.sh test macos` (full) | 91 passed, 0 failed, 3 skipped (iPhone-only) — final merged tree, `.tools/claude-pass/merged/mac-final.log` |
| `tools/native.sh test ios` (full) | 89 passed, 0 failed, 5 skipped (Mac-only) — iPhone 18 Pro simulator, iOS 27.2, `.tools/claude-pass/merged/ios-final.log` |
| `tools/check.sh` (contract build, Biome, typechecks, `bun test service studio/tests`) | `check: ok` — contract build (2 baseline warnings), Biome over 291 files (0 errors), both typechecks, 438 Bun tests |

Each package's gates, before and after captures, and timed recordings
(`--timing platform` with `simctl recordVideo`) are in its own directory. These are
ignored paths, so they are listed rather than linked:

| Directory | Contents |
|---|---|
| `.tools/claude-pass/nav/`, `.tools/claude-pass/ui/` | Evidence for the two original reviews |
| `.tools/claude-pass/u1/` … `.tools/claude-pass/u5/` | U1–U5 gate logs, `before/` and `after/` captures, `rec/` |
| `.tools/claude-pass/final-review/` | Final-review captures (`i*` iPhone, `m*` Mac), `rec/`, the mock service `srv/mock.ts` and the stale-id script |
| `.tools/claude-pass/pa/`, `pb/`, `pc/` | Polish gates (`logs/`), captures and recordings |
| `.tools/claude-pass/tok/` | Agent connection scope screenshots and fixture logs |
| `.tools/claude-pass/merged/` | Full-suite logs on the merged tree after P-B and P-C, plus reruns |

All cloud journeys ran against local mock services on `127.0.0.1:4318`, and no provider
requests were made. Live provider quality, physical-device audio and real VoiceOver
traversal were not exercised by this pass.

## Release

- **Mac:** `.tools/releases/Audio-Studio-Claude-pass-macOS.zip` (development signing, extracted signature verified; SHA-256 `10f5b43aa666ab21f6c17bd79933132149026621b1091a379c7bcf675e91b534`).
- **iPhone:** development build installed on the physical iPhone 16 Pro without removing app data.
- No real provider request or paid generation was made in this pass; native fixtures used local mocks.
