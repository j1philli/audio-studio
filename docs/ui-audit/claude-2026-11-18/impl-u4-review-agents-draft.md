# U4 implementation record: Review, Agents, Draft and their sheets

Scope: `layout.md` WP-C. That covers P1-3 (Agents), P1-4 (Review), P1-5 (the Mark note composer, which U2 deferred), P1-6 (Draft), the P2-10 copy pass in these routes, and the P0-4 button roles for these routes and their sheets (Approval, Send, Range, Import). The work builds on U2's shell and transport (`impl-u2-transport.md`) and keeps U1's navigation rules (`impl-u1-navigation.md`): sections still switch with `openSection`, tools open with `visit`, and sheets close with `back`. Line numbers refer to this clone's working tree when the record was written.

## What changed

### New leaf file: `studio/review-ui.contract`
This file holds the presentational parts. The root keeps all data and actions and passes them in as props, so `app.contract` gains call sites rather than markup.

| Part | Line | Use |
|---|---|---|
| `proposalState(status)` | `:8` | Turns a proposal status into editor language: "Waiting for you", "Approved by your rules", "Accepted", "Declined", "Expired". |
| `changeCount(n)` | `:10` | "1 change" / "2 changes". |
| `style ReviewRow` | `:12` | Row face for the grouped-list rows below. |
| `ReviewNoteRow` | `:27` | One Review note. Shows a Fix flag (orange) or Praise thumb (green), the comment (or the quote) and "Maya · 0:05". Tapping it opens Note. A trailing ▶ plays what was heard (`reference-<id>`). Swiping deletes it (`delete=`, test id `note-row-<id>-delete`). |
| `MarkComposer` | `:52` | P1-5. A Fix \| Praise segmented control, the place, Done (⌘↩) and a growing field ("What should change?" / "What works here?") that saves as you type. |
| `ProposalCard` | `:90` | Title and explanation open the detail. Below them sit a state badge and a change count, then the actions in order of weight: **Accept** (filled), **Listen** (bordered; it toggles B, the proposal), **Decline** (plain). Stale and waiting-to-confirm states each get one line. |
| `AssistantReply` | `:133` | The assistant's answer as a bubble, with "Open proposal" (bordered) and "Details". |
| `ReviewLink` | `:160` | Grouped-list row: symbol, title, optional subtitle, chevron, and a `testId` prop so existing ids survive. |
| `ChecklistRow` | `:180` | One Generate checklist step: a check or a dashed circle, title, detail and chevron. Tapping it goes where the step can be finished. |

`app.contract:4-5` imports these and `EmptyState`/`Badge` from `exact:content`.

### Review (P1-4), `app.contract:3968-4021`
- The body is an inset-grouped `list`, as Produce is. Top to bottom:
  1. A status section that appears only when needed: notes ready to send (`inspect-package`), Undo delete (`undo-note-delete`), Stop playing, and errors and results. The three `text` nodes that used to render empty (`prepareError`, `review-status`, `review-resolution-status`) are now inside `if … != ""`.
  2. **Notes**, with `ReviewNoteRow`s. When there are none, it shows the empty state: a flag symbol, "No notes yet", one line ("Play the episode and tap Mark when something needs a fix.") and one action, **Play episode** (`review-play`). The footer (`outbox-state`) uses plain language with the plural fixed: "1 note to send. The agent hears what you heard." / "Everything has been sent." / for a local episode, "Notes stay on this device. Open a cloud episode from its show to send them." The old line was "1 unsent changes · 0 deliveries".
  3. **Sent**: receipts as rows (`receipt-<id>`, "Version N").
  4. **Checks & history**: Audio checks, Transcript, History and Cloud versions as chevron rows. Their ids (`open-quality`, `open-transcription`, `history-panel`, `open-sync`) are unchanged.
- The primary action is **Send** (`send-review`, filled).
  - Where the sections are in the toolbar (`headerSections`: Mac, iPad, landscape), it is the section's own header group (`:3457`).
  - On iPhone portrait it is a full-width filled "Send 1 note" under the notes (`:4004-4008`). In the bar, a fifth item pushes UIKit's title out; U2's tree already showed this with "Send…" (`before/ios-review-cloud.png`).
- Removed from Review: the headline that repeated the episode title, both disclaimer paragraphs, the "Local review · …" line, the always-on inline `MarkerEditor` (note detail and the Mark composer replace it), and the `note-notice` button (the transport label slot already shows the notice).

### Mark composer (P1-5), `app.contract:4126-4128`, `:2153-2170`, `:2900-2904`
- Marking stays instant. `addReview` saves the note exactly as before. It now records `markComposerSource` and `markComposerFloor`, the highest note id so far (`:2901-2902`). `composerNote` (`:2155`) is the newest note above that floor, so the composer appears as soon as the note exists. A quick second Mark moves it to the newer note.
- The composer docks at the bottom of the episode column, above the transport, on home, performance, review, receipt, history and revision (`markComposerRoute`, `:985`). It does not appear on Note, which has its own editor, or on Produce or Agents. It shows only on the top entry, so its ids (`mark-composer`, `marker-comment`, `mark-kind-fix`, `mark-kind-praise`, `mark-done`) never repeat.
- **No section jump.** A paused Mark used to `openSection(review)`. That now happens only from a route that cannot host the composer (`:2903`), such as Quality or Transcription.
- The field takes no automatic focus, so the keyboard never interrupts listening. Typing saves through the same `comment` → `setMarkerComment` queue as Note. Escape blurs the field, and Done (`closeMarkComposer`) puts the composer away.
- **Fix ⇄ Praise after the fact.** `markKind` (`:2163`) is a new action. It goes through the same `commentSaved` queue, so it is serialized with comment saves and versioned like them. It calls the new data source `setMarkerKind` (`app.ts:915`): the same guard, version check and version bump as `setMarkerComment`.
- iPhone geometry is in `after/ios-mark-composer.png`, `ios-mark-keyboard.png` and `composer-layout.log`. While playing, the composer spans y 392–497 above the 83-pt transport (757–840), and playback continues. When its field takes focus, the transport hides (U2) and the composer sits directly on the keyboard bar: Play/Pause at y 504, keys from y 539, under iOS's default `resizes-content`. Choosing Praise there saved `kind: keep` (the `state` read in the log).

### Agents (P1-3), `app.contract:3836-3886`; header `:3461-3466`
- The layout follows the chat pattern: a thread, then a docked composer, then U2's capsule.
  - The thread lists proposals as `ProposalCard`s, then the assistant's replies as `AssistantReply` bubbles.
  - With neither, it shows `EmptyState` (sparkles, "No proposals yet"), with a message that differs for cloud and local episodes.
  - The composer is a rounded field ("Ask for an edit…", `assistant-prompt`) with a filled Send arrow (`ask-assistant`). A one-line caption sits under it: "Uses your OpenAI limit. Nothing changes until you accept a proposal." For a local episode it reads "Agents work on cloud episodes. Your request is kept as a draft."
  - A successful request now clears the composer (`afterAssistantAsked`, `:1548`). A refused request keeps the text.
- Check for proposals (`sync-agent`, refresh symbol) and Agent settings (`agent-menu`, `symbol:adjust`) go in the toolbar where `headerSections` holds. On iPhone portrait they sit at the right of a slim "1 proposal" row at the top of the thread.
- The Agent settings menu holds Connections (`agent-connections`), Approval rules (`approval-rules`), Background work (`agent-background-work`) and Transcripts & word checks (`agent-transcription`). This replaces the two buttons at the top, the "An extra pair of ears" slogan, its paragraph, the approval-rules explanation and the cloud-only footnote.
- Local episodes no longer show disabled cloud actions in the body. The only hints are the empty-state message and the caption.

### Proposal and job details, `app.contract:3887-3967`; `ProviderReceipt` `:5904`
- Proposal:
  - The top shows the title, the explanation, a state `Badge` and the change count. The old line was "Based on revision 0 · pending".
  - A **Listen** card has two rows: "Around the change" and "Whole episode", each with **Before** and **After** (bordered, `aria-pressed`). These replace the four "A · Hear before / B · Whole proposed version" buttons and their two captions. The seek, strip and **Stop preview** (`proposal-return`) appear inside the card while it plays.
  - Each change has its own Before / After.
  - Decisions: **Accept** (filled) or "Apply now" when authorized, and **Decline** or "Don't apply". A lost acknowledgement offers "Send decision again".
  - Explanations are one sentence each.
- Job details (`ProviderReceipt`): titled "Job details".
  - Refresh is bordered, and "Open proposal" is filled.
  - Page arrows are chevrons. "Cancel request" is destructive. "Try again" and "Recover received audio" are bordered.
  - "Enter the actual charge" opens the billing entry, and "Save charge" (filled) records it.
  - The amount reads "Reserved $0.0012 · charged: …".
  - The remaining receipt and provenance words are gone from visible copy.

### Note, Receipt, History, Revision (copy and roles)
- Note (`:4022`):
  - Title "Fix · Maya". One line gives the time, "earlier take", and the send state for cloud episodes; "listening revision 0" is gone.
  - Buttons: **Play what I heard** and **Show in episode** (bordered), then a red Delete note.
  - The missing-note state reads "This note was deleted." with **Back to Review**.
  - `MarkerEditor` (`:5444`) asks "What should change?" / "What works here?", with the status "Saved" / "Saving…" / "Not saved".
- Receipt (`:4050`): a "Version N" line and "Play what was sent". The receipt label plural is fixed in `workspace.ts:51` ("1 note · …").
- History (`:4069`): one sentence of intro. Rows are "Play this version" (bordered) and "Restore".
- Revision (`:4086`):
  - "After version N · changes …", then a radiogroup ("Around the change | Whole version"; this was a tablist), then **Before** / **After**.
  - **Restore this version** (filled). Previous version ‹ and Next: … ›.
- Titles on the shell's shared title line (`:3442`) changed: "Delivered package" → "Sent notes", "Audio history" → "History", "Proposed edit" → "Proposal", "Provider receipt" → "Job details", "Revision N" → "Version N". **Merge note:** this line is shared. U4 changed only those string literals at its end; U3 may also edit the performance branch of the same line.

### Sheets (copy and roles), `:4147-4260`
- **Approval rules**: an inset-grouped form.
  - A switch, "Accept small level changes automatically", with a one-sentence footer.
  - A **Limits** section: "Passages changed, at most" and "Length of the change, at most … s".
  - A "What the checks confirm" section with one sentence.
  - Cancel / **Save** (`bordered-prominent`).
- **Send notes**: a grouped list with the header "1 note · version 0".
  - Each note shows its kind and quote, the comment, then the reference in secondary text.
  - One footer covers what the agent receives and the 1,000-change batch limit.
  - Actions: "Don't send yet" or "Check whether it arrived".
  - Cancel / **Send** (prominent).
- **Range**: "Select by time" (was "Precise range"), Cancel / **Apply** (prominent), one sentence.
- **Import**: "Add a recording", Cancel / **Add** (prominent), a bordered "Choose a file…", and one footer sentence.

### Draft: Script · Cast · Generate (P1-6), `app.contract:4284-4440`; components `:5513-5603`
- **Bug fixed.** "Opening this draft…" no longer appears under every loaded draft. Loading, error and ready are now three exclusive branches (`draftError` / `not draftReady` / `draftReady`).
  - The loading branch deliberately has no indeterminate `progress`. An animating spinner kept `clock settle` from finishing, so two experience tests never saw the draft open.
- The header trailing button is **Next** on Script and Cast (Script → Cast → Generate). On Generate it is the filled **Generate** (`generate-episode`, with the cost in its `aria-label`).
- The grey duplicate show name is gone, and "Show name" now appears once, as a labelled row (`ShowNameEditor`). "Service address & pairing" (`production-connection`) is removed from Draft.
- The form is inset-grouped:
  - **Script**: `DraftEditor` is one section with a Title row, the script field, "Import a text file…" and "Pause between turns … s", plus a format footer. "Add Guest to the cast" (`detect-speakers`) appears only when the script names speakers who are not in the cast, on both Script and Cast. The footer reads "2 speaker turns · Saved on this device".
  - **Cast**: `CastEditor` gives one section per speaker: Voice service (Fish / OpenAI / xAI), Voice ID ("From fish.audio"), xAI language and speed, a personality field, and a one-line footer about cost. A **Voices** section holds Browse Fish voices, Advanced Fish settings and Refresh shared cast. Conflict choices became a radiogroup with a filled "Use this cast".
  - **Generate**: a "Before you generate" checklist:
    - Script (✓ "2 turns ready" or the script's issues) → Script tab.
    - Voices (the missing voice IDs) → Cast tab.
    - Fish (connected · credits left, or "tap to connect", `connect-fish` / `fish-status`).
    - Voice services → Settings, only for an OpenAI or xAI cast.
    - Save for generation (`prepare-episode`).
    - Check again (`refresh-generation`).
    
    The footer gives the cost and "Generating keeps going when the app is closed." Progress has its own section, with Refresh progress and Open in editor.
- Notices: "Up to date.", "Saved for generation. Check the voices and cost, then tap Generate.", and "Generating. It keeps going when the app is closed." (`:3087-3096`).

### Test ids
Every id that the studio tests and the `tools/native_*.ts` fixtures tap survives. These ids are new: `mark-composer`, `mark-kind-fix`, `mark-kind-praise`, `mark-done`, `mark-place`, `note-row-<id>` (with `-delete`), `review-empty`, `review-play`, `agent-menu`, `assistant-composer`, `proposal-card-<id>`, `card-accept-/card-listen-/card-decline-<id>`, `check-script`, `check-voices`, and `*-detail`. Retired: `review-tools` (a wrapper), `delete-note-<id>` (now the swipe action), `production-connection`, and `preflight-batch-limit` (now the Send footer's id).

## Deliberate test updates
- `studio/actions.test.contract` ("wide Review and History…"): a paused Praise now stays in Edit with the composer up, so the test asserts `episodeSection == "edit"` and `mark-composer`, then taps `section-review`.
- `studio/reviewflow.test.contract`:
  - Test 1 and "outbox and detail…" tap `section-review` before `marker-1`.
  - After a reload the composer is gone (`expect tree missing "mark-composer"`) and the comment is checked in Note, which the test already did. This replaces the old Review-inline expectation.
  - "a timeline note…" now expects the stack to stay on `home` with the composer, and that Done closes it.
- `studio/app.test.contract` ("Fix and Praise…"): expects `mark-composer`, then `back`, `section-review` and `note-row-1-delete`. It used to tap `delete-note-1` on the Review the paused Mark jumped to.
- `studio/navigation-model.test.contract`: `tap "agent-menu"` comes before `agent-connections`.
- `tools/native-review.test.contract.in`: `tap "section-review"` comes before the first `send-review`. The native review fixture was not rerun; it needs the shared port 4318.

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` | exit 0. No errors. Only the 2 baseline `tamber-unreachable` warnings (`app.tamber:4`, `workflow-ui.contract:26`); the first now also names macOS switches because Approval has a switch (`u4/contract-build.json`) |
| `tools/native.sh test macos` (full, under `/tmp/audio-studio-mac.lock`) | **80 passed, 0 failed, 3 skipped** across 12 files; exit 0 (`u4/mac-full-1.log`). The lock was released afterwards. |
| `tools/native.sh test ios --sim 2EBD2DEE…`: navigation-model, reviewflow, actions, app, navigation-guards, audition, continuity, experience | **66 passed, 0 failed, 3 skipped**: 5 + 6 + 3 + 25 + 3 + 6 + 5 + 13 (`u4/ios-targeted-3.log`). In `ios-targeted-1.log`, 4 tests failed. Two were real: an indeterminate spinner on the Draft loading state blocked `clock settle`, and it was removed. The other two were test steps that needed `back`/`section-review`, and they were updated. |
| `bun test service` | **412 pass**, 0 fail (`u4/bun-service.log`) |
| `bun x tsc --noEmit` | exit 0 (`u4/tsc.log`) |

## Evidence (`.tools/claude-pass/u4/`)
- Scripts:
  - `cap-ios.sh`: local episode, iPhone 17 Pro `2EBD2DEE…`, `--touch platform`.
  - `cap-mac.sh`: 1280×800, `--chrome platform`, takes and releases the shared lock.
  - `cloud_capture.ts`: a local mocked service on the granted `127.0.0.1:4318`, a generated cloud episode, an external MCP proposal and a mocked assistant reply. No provider requests; `providerCalls: 0` in its output.
- `before/` was captured on the unmodified U2 tree:
  - Local: `ios-review-empty`, `ios-after-mark`, `ios-after-praise`, `ios-review-notes`, `ios-note`, `ios-agents`, `ios-agents-keyboard`, `ios-range`, `ios-import`, `ios-draft-script`, `ios-draft-cast`, `ios-draft-generate`.
  - Cloud: `ios-agents-cloud-empty`, `ios-agents-proposal`, `ios-agents-assistant`, `ios-proposal`, `ios-proposal-playing`, `ios-approval`, `ios-review-cloud`, `ios-send`.
  - Mac before shots are U2's captures of the same tree (`mac-*-u2tree.png`).
- `after/` has the same names, plus:
  - `ios-agent-menu.png`: the Agent settings menu in the app's own drawing; on the display it is a UIMenu.
  - `ios-mark-composer.png` (playing), `ios-mark-keyboard.png`, `ios-mark-done.png` and `composer-layout.log`.
  - `mac-review-empty`, `mac-after-mark`, `mac-review-notes`, `mac-agents`, `mac-draft-script/cast/generate`. As in U2, the window's right edge falls past this display at x ≈ 1145.

What the captures show:
- Review leads with its notes. The empty state is one symbol, one line and one button. Checks are chevron rows.
- After Mark, the composer sits above the transport on Edit and on Review, and the transport stays put.
- Agents is a thread with a docked composer above the capsule. The episode title stays in the iPhone bar.
- Draft has a single title, a Next/Generate primary and a four-row checklist instead of four competing buttons. The stray loading line is gone.

## Deferred / not done
- **Auto-focus on Mark.** Deliberately not done, so the keyboard never covers the transport during listening. It would be a one-line `focus("edit-marker-comment")` in `afterSaved` if the owner wants it.
- **Voice picker for Cast** (P1-6, "push the Voice library in pick mode"). Not built. Voice ID is still a text field, now a labelled row with a "From fish.audio" hint.
- **Outline sheet copy.** Left to U3, since the task scoped Approval, Send, Range and Import.
- **Pull-to-refresh** on Agents and Draft is not available in Exact here. Refresh stays as an icon or a row.
- **Data-module wording.** The Send sheet's per-note reference line ("take e21b218a · source 0.00–0.00s · listening revision 0") and `Marker.anchorLabel` come from `review.ts`/`workspace.ts`. The views no longer show `anchorLabel`, but the reference line is still shown, in secondary text. Rewording it in the data module is left out, because service tests pin those strings.
- **Approval rows.** On iPhone, the long labels ("Passages changed, at most") push the value field onto a second, right-aligned line. Shorter labels would keep each row on one line.
- **Grounds.** Review and Draft use the grouped (black) ground, as Produce does, under a `studio.canvas` header band. That is U5's single-ground decision.
- **Native fixture runs.** `tools/native_review_fixture.ts` and `native_agent_fixture.ts` were not run. They bind `127.0.0.1:4318`, which other implementers share, and the agent fixture hard-codes another simulator. Every id they tap still exists. The agent fixture's 1100×780 Mac drive finds `sync-agent` in the toolbar.
- The `studio/target` directory copied from the main checkout was deleted in this clone. Its dep-info named the other path and broke the first iOS build. It is a build artifact, not source.

## Files changed
- `studio/app.contract`
- `studio/review-ui.contract` (new)
- `studio/app.ts` (`setMarkerKind`)
- `studio/workspace.ts` (receipt label plural)
- `studio/app.contract.d.ts` (regenerated by the build)
- `studio/actions.test.contract`
- `studio/reviewflow.test.contract`
- `studio/app.test.contract`
- `studio/navigation-model.test.contract`
- `tools/native-review.test.contract.in`
- `docs/ui-audit/claude-2026-11-18/impl-u4-review-agents-draft.md` (this file)
