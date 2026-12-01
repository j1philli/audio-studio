# P-B implementation record: content screens and consistency (2026-11-19)

Scope: `final-review.md` P1-3, P1-4, P1-5, P1-8, P1-9, P1-10, P1-11, P1-12, the content-screen P2 items, and §4 "Stale automation". P-A has the transport and mini-player, `policy.contract`, the episode shell header and ⋯ menu, the selected-clip strip, `Passage`, keyboard shortcuts and `MarkComposer`. I didn't touch any of those. Line numbers refer to this clone (`as-pb`) as I left it.

## Merge notes for the lead (read first)

1. **The button and card styles moved into a new file, `studio/roles.contract`.** `PrimaryAction`, `SecondaryAction`, `RowAction` and `GroupedCard` are defined there now, plus the new `HostCard`. They are no longer at the end of `app.contract`.
   - **Why:** `review-ui.contract` can't name a style declared in `app.contract`, because that would be an import cycle.
   - **Imports:** `app.contract:7` and `review-ui.contract:4` import the styles from the new file.
   - **If P-A also uses these classes** in `workflow-ui.contract`, add `use PrimaryAction, … from "./roles.contract"` there. Don't re-declare them.
2. **Every grouped `section` is now `class=(hostCards ? HostCard : GroupedCard)`.** That is about 60 sites, a mechanical change: the old `section class=GroupedCard`, and the bare `section`s in Review, Send, Approval, Produce and Draft. `hostCards` is declared at `app.contract:2302`. A section P-A adds should use the same expression.
3. **The shell's content column changes colour by layout** (`app.contract:3824`, `workspace-detail`). It is `ground.card` only when it is the wide inspector, and `ground.page` otherwise. This is the line that made Agents, Note, Sent, Proposal and Clip stand on the lighter card colour on iPhone. It sits in the shell body, not in the header or ⋯ menu.
4. **The mark call site changed by one argument** (`app.contract:3049`). `focusedClip` was appended to the `captureNote(…)` call. The rest of P1-5 is in the data module.
5. **`app.tamber:23` adds the role override `secondary-grouped-background = ground.card`.** It is the change that actually puts `ground.card` on the cards (see P1-3).

## Changes

### P1-3 / P1-8: one ground and one card system
**What I found.** On iOS, `section background-color` never reached the cells. UIKit draws every inset-grouped cell in the theme role `secondary-grouped-background`, falling back to system grey (`ExactGroupedLists/GroupedListIOS.swift:1069-1073`). Only `transparent` has an effect: it removes the card.

So U5's `GroupedCard` was grey on iOS as well. The before-screenshots measure the same `#252528` on Library, Settings, Review and Produce. On the Mac the section colour painted a band behind AppKit's own row card, which is P1-8.

**What I changed:**
- **`app.tamber:20-23`:** `secondary-grouped-background = ground.card`. Every grouped card on iOS and macOS is now `ground.card`. Measured `#262f33` on iOS, which is `ground.card` in the display profile; it was `#252528` before.
- **`roles.contract`:**
  - `GroupedCard` is the iOS section (it keeps the card).
  - `HostCard` is transparent, so the Mac draws only its own row card: one surface per group (`after/m01-library-1280.png`, `m15-settings-1280.png`).
  - `hostCards` is `viewport.hover == "hover"` (`app.contract:2302`; `hover` was added to `shape Viewport` at `:448`).
- **`background-color="ground.page"` on the four lists:**
  - Review (`:4172`)
  - Send (`:4401`)
  - Approval (`:4359`)
  - Draft (`:4498`)
- **Card class** on every section of Review, Send, Approval, Produce and Draft. `DraftEditor` and `CastEditor` take a new `hostCards` prop for this.
- **Shell content ground** (`:3824`): see merge note 3. iPhone page-edge samples now read `#192123` (`ground.page`) on Edit, Review, Produce, Agents, Note, Sent, Proposal and the Clip/Mix screen. Before, Agents, Clip and Note read `#262f33` and Draft read `#000000`. **Switching Edit ↔ Review no longer flips the ground.**
- **Button roles** (`PrimaryAction`, `SecondaryAction`, `RowAction`):
  - Review: Send, Play episode, the note page's Play/Show, History.
  - Send/Sent: Play what was sent.
  - Agents: card Accept and Listen, the assistant's Open proposal.
  - Proposal: Before, After, Accept, Show in History.
  - Draft: Generate is now the screen's `PrimaryAction` under the checklist, `generate-episode` at `:4605`. The other Draft row buttons are `RowAction`.
  - Produce: rows.
  - Mix: Apply, Hear now, Hear changes.
- **`ReviewLink` matches `NavigationRow`** (`review-ui.contract:168`): `ink.accent` symbol, Body title, tertiary chevron. Review, Produce and Settings push rows now look the same.

### P1-4: Send and Sent in plain language, and what happens after a send
- **Note references** (`workspace.ts:7-15`, `sentNote`): the reference is now "Maya · 0:11". Take hashes, source windows and the listening revision stay in the package the agent receives.
- **Receipt label:** "1 note", plus a new `sent` field (`shape Receipt`, `app.contract:556`) with the local time, for example "Nov 19 at 6:43 AM" (`sentLabel`, `Intl.DateTimeFormat`). The UTC stamp is gone.
- **Send sheet** (`:4395-4440`):
  - The title reads "Send 1 note".
  - Each note is one line, "Fix · Maya · 0:00 — “Welcome back…”", with the comment beneath.
  - The footer is one sentence.
  - "Don't send yet" and the 1,000-changes sentence are gone.
  - Retry is now "Send again".
  - Errors are shown in `ink.warning` with `role=alert`.
- **Cancel now does what "Don't send yet" did.** `cancelSend` (`:3291`) puts an unsent package back into Review. A package that may already have been sent stays, so "Send again" or "Check whether it arrived" can settle it.
- **After a successful send, or a resolved one, the app returns to Review** (`afterReviewSent`, `:3312`; `afterReviewResolved`) instead of pushing a receipt. The footer says "Sent. The agent hears what you heard." (`sentNotice`, `:2288`). The Sent section lists each delivery as "1 note / Nov 19 at 6:43 AM"; its rows are `sent-1`, `sent-2`, ….
- **Receipt page** (`:4255-4270`): titled "1 note · Nov 19 at 6:43 AM". Each note is a `ground.card` card.

### P1-5: a mark belongs to the selected clip
- **`review.ts:11-24`:** added `MARK_TOLERANCE = 0.05` and `snapToClip(project, at, focus)`.
  - A paused point mark within ±0.05 s of the selected clip is moved inside that clip. Otherwise it goes to the nearest clip within tolerance.
  - `capture(…, focus)` uses it.
  - `captureNote` passes `focusedClip` through (`app.ts`; `app.contract:3049`).
- **Verified on iPhone:** I tapped `clip-3` and pressed Mark while paused. The note came back as `{"context":"Maya","clipId":"3","at":11.756}` and Review shows "Maya · 0:11".
- **"Timeline moment" is never shown** (`review.ts:38-42`):
  - An older note with no reference still gets its speaker when one is within tolerance. Otherwise its context is empty, and Review, the note page and Send show only "0:11".
  - Notes spanning several voices show "Maya & Eli" rather than "2 audio references".
  - The internal `anchorLabel` values no longer show the listening revision. The legacy "Original absolute time" label is kept for `listening.test.ts`.

### P1-9: connection errors and connected state
- **`app.ts:208-227`:** `api()` turns a request that never reached the service into a sentence (`unreachable`):
  - "This address isn't allowed. Use your service's https:// address."
  - "Couldn't reach 127.0.0.1:9. Check the address…"
  - "… didn't answer in time."
  - A 401 or 403 becomes "The service didn't accept this pairing token…".
- **Settings** (`:5285-5305`):
  - A Status row: "Connected · 1 show" in `ink.accent`, or "Not connected" (`serviceLinked`, `:2283`).
  - Connect becomes "Reconnect" once connected.
  - The token placeholder reads "Saved".
  - The result line is `ink.warning` with `role=alert` on failure, and "Connected. Shows and providers are up to date." on success.
  - "Download latest generation" became "Download the newest episode", because it doesn't refresh shows.

### P1-10: Agents shows each proposal once
- **One card per proposal**, with its origin as a caption: "From the assistant · you asked: “Give Eli a little more headroom.”" (`after/i44-agents.png`).
- **Where the request text comes from:** the service's task list doesn't carry it. `askAssistant` now stores the prompt on the device beside the task it started (`assistant-inbox.ts:9-18`, `rememberAssistantRequest`). The data module joins it in: `AssistantTask.request` and `AgentProposal.origin` (`app.ts` `agentInbox`, `proposalOrigin`). This avoids the row-times-row lookup the build warned about.
- **No duplicate assistant card.** An assistant task whose proposal is already a card isn't listed again (`assistantThread`, `:1567`).
- **One card style:** `ground.card`, no outline, full width, for both `ProposalCard` and `AssistantReply` (`review-ui.contract:92-166`).
- **No double heading.** The "Proposals" heading is gone when the count row shows. On wide windows the count is the heading.
- **The keyboard goes away** after a successful ask (`afterAssistantAsked` calls `blur()`).

### P1-11: proposal detail
- **One Before | After control** (`:4110-4150`):
  - A scope picker (Around the change | Whole episode), from `setProposalScope`. Changing scope while a side is playing replays that side.
  - One Before | After pair of `SecondaryAction` buttons (`hearProposalSide`, `:2613`).
  - When playing, a seek bar, a time readout with a Stop button, and the audition strip.
- **Changes** is one card. Each change has only a Play button, which plays the side last chosen.
- **The Listen group** is on the same 16-pt card as the rest.
- **Test ids:** `proposal-before`, `proposal-after`, `proposal-seek` and `proposal-return` are kept. New ids are `proposal-scope-change`, `proposal-scope-whole` and `proposal-change-play-<id>`. The `proposal-whole-*` ids are gone, and the fixture was updated to match.

### P1-12: one name per destination
- **Produce rows** (`:3999-4040`):
  - Selected clip: Open clip, Voice settings.
  - Episode: Script & cast, Voices.
  - Music & pronunciation: Music, Pronunciation.
  - Recordings: Add a recording…, Storage.
- **All Produce rows are `ReviewLink` push rows.** "Copy script & cast to edit" is a `RowAction`. When nothing is selected, the Selected clip section says what to do.
- **Destination titles renamed:**
  - "Performance controls" → "Voice settings"
  - "Pronunciation notebook" → "Pronunciation"
  - "Music sources" → "Music"
  - "Check audio" → "Audio checks"
  - "Transcripts & words" → "Transcript", and the Agents menu item to match
- P-A renames the ⋯ menu entries.

### P2 (content screens)
- **Mix tab** (`:3955-3975`):
  - The level curve has a caption: "Level across the clip · no fades yet" or "… with these fades". It draws in `ink.accent` over a filled `ground.selected` area, so it reads as a graph, not a bug.
  - The GPS "locate" glyph is gone from Mix.
  - "Loudest point" is now "Peak", and the value reads "−2.6 dB" instead of "dBFS".
  - Apply, Hear now and Hear changes take the button roles.
- **Timeline clip:** the label reads "Maya · 0:00.0" (`tenths`, `:5555`). The move bar is transparent and muted, so the waveform shows through it.
- **Developer and provider copy:**
  - Provenance: "Voices by Fish Audio" (`episode-project.ts:14-15`).
  - "Retakes need a generated episode." (`takes.ts:21`)
  - Cloud show footer: "…open an episode, then Produce › Copy script & cast to edit."
  - "Uses your AI spending limit."
  - Money reads "$0.00" or "Under $0.01" (Providers, and the receipt estimate).
  - The Voice ID placeholder reads "Paste a voice ID".
- **Providers Limit row:** the label is "Limit", with a "$" and a right-aligned field (`:5428`).
- **Library:** cloud show rows say "· In the cloud" (`library-ui.contract:33-35`).
- **Draft on wide windows:** Script/Cast/Generate sit in the toolbar header (`:4470`, `after/m14-draft-1440.png`), as the episode's sections do. Narrow windows keep the content segment.

### Stale automation
| File | Change |
|---|---|
| `tools/native-music.test.contract:65` | Removed the `open-clip-mix` step. |
| `tools/native_generation_fixture.ts:45` | Refresh comes from Settings › `connect-service` instead of the wide-only `refresh-library`. `open-outline` and `outline-2` became `clip-2`. |
| `tools/native_sync_fixture.ts:15,28,32` | `outline-2` / `outline-5` became `clip-2` / `clip-5`. `refresh-library` became `connect-service` before Back. |
| `tools/native_real_audio_hour.ts:15`, `native_stress.ts:32`, `native_structural_stress.ts:24,28` | Dropped `listen-view`, which the default script view doesn't have. The outline search became `type score-query …` then `tap clip-N`. |
| `tools/native_stress.ts:41` | `nudge-later` became `type clip-position "<k×0.25>"` then `tap apply-timing`, which keeps the expected `floor(cycles/5)×0.25` start. |
| `tools/native-review.test.contract.in` | Rewritten for the new Send flow: Cancel discards, Send returns to Review, open the delivery with `sent-1`, `expect tree missing "send-result"`. |
| `tools/native-uncertain.test.contract.in:19` | Uses `connect-service`. |
| `tools/native_review_fixture.ts` | The lost-reply recovery no longer checks the deleted `discard-package` id. |
| `tools/native_agent_fixture.ts:35` | Uses `proposal-scope-whole` with `proposal-after` / `proposal-before`. |
| 4 runners (`native_{uncertain,agent,generation,sync}_fixture.ts`) | The simulator can be set with `EXACT_SIM` (default unchanged). |
| `service/*.test.ts` (5 files, 17 calls) | `captureNote` takes its new tenth argument, `''`. |

## Gates
| Gate | Result |
|---|---|
| `contract build app.contract --json` | No errors. Only the 2 baseline `tamber-unreachable` warnings. |
| `tools/native.sh test macos` (full, under the lock) | **83 passed, 0 failed, 3 skipped** across 12 files, exit 0, which matches the baseline (`pb/mac-full-1.log`). |
| `tools/native.sh test ios --sim 60B88DF6…` (full) | **83 passed, 0 failed, 3 skipped** across 12 files, exit 0 (`pb/ios-full-1.log`). |
| `bun test service` | 416 pass, 0 fail (`pb/bun-service.log`). |
| `bun x tsc --noEmit`, `tsc -p tsconfig.tools.json` | Both exit 0 (`pb/tsc.log`, `pb/tsc-tools.log`). |

**Native fixtures I touched, run one at a time on 4318, all on iPhone `60B88DF6`:**
- `native_review_fixture.ts` + `native-review.test.contract.in`: passes, in both the normal and `--lost-reply` modes (`pb/native-review-ios.log`, `pb/native-review-lost-ios.log`).
- `native_uncertain_fixture.ts ios`: passes (`pb/native-uncertain-ios.log`).
- `native_agent_fixture.ts ios`: passes, including the whole-episode A/B through the new scope control, with 0 provider calls.
- `native_generation_fixture.ts ios`: the first drive, which I touched, passes: pairing through `connect-service`, Draft, and `generate-episode`. The second drive (`.job`) fails at `tap show-1`, because relaunching with saved storage opens the episode editor rather than the Library. That is relaunch restore, not something these changes touch. It wasn't fixed.
- Not run: the sync, stress, structural-stress, real-hour and music fixtures. They are long or Mac-heavy. They were edited only for test ids.

## Evidence (`.tools/claude-pass/pb/`)
- **`before/`:** the final review's captures of the same tree (iPhone `i*`, Mac `m*`), copied in.
- **`after/`, iPhone:**
  - Library, Edit (`i02-edit-cloud`)
  - Review: `i22`, `i29` unsent, `i33` after send
  - Send sheet `i30`, Sent `i31`
  - Produce `i34`, Mix `i09` / `i09-mix-fade`
  - Agents: `i32-agents-empty`, `i44` with the proposal
  - Proposal: `i45-proposal-detail`, `-after`, `-whole`
  - Draft: `i47` / `i48` / `i49`
  - Settings: `i24-settings-error`, `i24-settings-connected`
  - Providers `i37`, Library with the cloud cue `i25`
- **`after/`, Mac** (`--chrome platform`):
  - 1280×800: `m01`, `m15`, `m03`, `m05`, `m07`, `m10`, `m13`, `m44`, `m45`
  - 1440×960: `m13-review-1440`, `m13-review-unsent`, `m14-draft`, `m14-draft-generate`, `m15-settings-connected`, `m30-send-sheet`
- **A Mac capture artefact:** `m33-review-after-send-1440` shows the mock service refusing the delivery id. Both agents run with a frozen clock, so the Mac client got the same client id as the iPhone, and the iPhone had already used it. Successful Send → Review is evidenced on iPhone (`i33`).
- **Ground samples** (page edge, iPhone): `#192123` on every screen in `after/`, cards `#262f33`. Before, `#192123` on Edit, `#262f33` on Agents, Clip and Note, and `#000000` on Draft.
- Drive logs: `run-i*.log`, `runm*.log`. Mock service: `srv/mock.ts`, a copy of the final review's.
- **Repository file changed by the run:** `native_agent_fixture.ts` rewrote `docs/ui-audit/evidence/navigation-n7-proposal-ios.png`, as it always does.

## Not done
- **Mix's 50/75/100 % presets are kept.** Six test files and `native_stress.ts` press `quieter`, `medium` and `original`. Removing them means rewriting those tests to use the slider; I left that as a separate change.
- **The Cast "Voice ID" is still a field.** Only its placeholder is friendlier. A picker of the show's Voices needs a data source.
- **The bundled sample's provenance**, "Local system-voice test fixture", is unchanged. It comes from `fixture.json`, `app.test.contract:104` checks it, and it is shown in the Edit score footer.
- **Not done on the Mac:**
  - Settings in its own window.
  - The Server field truncating without an ellipsis (a host behaviour).
- **Other screens:**
  - `AuditionStrip`'s "1:06.858 window · source peak envelopes" caption, inside proposal and history.
  - The Agents menu "Connections" item (P1-1, which is P-A's).
  - "Fix saved at this moment" (P1-6, P-A).
- **Mac idiom:** macOS draws `buttonStyle="filled"` (Accept) as a grey bordered button. That is the host's look, unchanged from U5.
