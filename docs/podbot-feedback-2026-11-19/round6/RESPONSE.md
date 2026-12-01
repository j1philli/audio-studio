# Response to round 6: six issues from Jace 3 v4/v5 (2026-12-01)

**Status:** design only. Nothing was implemented, committed or deployed, and the MCP schema is unchanged. No Fish, OpenAI or xAI calls were made, and nothing ships until Josh says yes. The brief is in [r6-brief.md](r6-brief.md). This round is filed as `round6/` because `round5/` already holds the Nov 22 ducking fix.

**Method.** Three agents wrote proposals independently, each on a different model, from the same brief and code pointers:
- [proposal-opus.md](proposal-opus.md) (Claude Opus 5.5)
- [proposal-gemini.md](proposal-gemini.md) (Gemini 4 Neon)
- [proposal-gpt.md](proposal-gpt.md) (GPT-6.2 Astra)

I compared them and checked each disputed claim against the code before choosing; the checks are noted under each issue. The Jace 3 run notes on Pod Bot's box weren't available here, so all counts come from the brief.

## Summary

| # | Recommendation | Lives in | Auto-fix | Effort |
|---|---|---|---|---|
| 1 | A markup lint over the text as sent. **Every** name lift and leading lift blocks spending, with a per-line override | `studio/markup-lint.ts`, used by prepare/get_episode replies, the generate and retake gates, and a standalone `lint_script_markup` | Suggested | M, 2–3 d |
| 2 | **Retakes use the live show picks.** A show-wide stale-pronunciation audit, plus an `affected` count when a pick changes | `list_stale_pronunciations` (read), the `select_show_pronunciation` reply, `Takes.request` | Suggested (write the term) | M, 2–3 d |
| 3 | Per-model direction capability, up front, and a typed refusal that carries a suggested inline tag | `studio/model-capabilities.ts`, used by `get_provider_capabilities`, `list_line_takes`, the retake path and the app quote | Suggested | S, 1 d |
| 4 | A 4 s default loop crossfade, with the seam snapped back into a line gap (new layouts only), plus an audit finding for existing heads | `place()` in `studio/episode-project.ts`, and `audit_episode_audio` | Applied to new layouts; a crossfade op is suggested for existing ones | M, 2–3 d |
| 5 | Phase 1: carry markers through rebase and merge, a marker edit op, and move-first ad advice measured on the head. Phase 2: markers anchored to lines | `studio/sync-rebase.ts`, `studio/sync-merge.ts`, `propose_sync_edits`, `service/ad-segments.ts` | Shifting is applied; break moves are suggested | P1 M, 2 d; P2 M, 2–3 d |
| 6 | **Hide empty** and an undoable **Dismiss all empty** in Review, plus `empty` flags, counts and a `commentedOnly` filter for agents | App Review list (`studio/app.contract`, `studio/sources-review.ts`) and the note reads | None. Dismissing is the owner's undoable action | S–M, 1.5 d |

**Suggested order:** 2 (the retake half is small and stops new stale takes today), 1, 5 phase 1, 3, 6, 4, then 5 phase 2. Total about 2.5 weeks.

---

## 1. Pre-render markup lint [TOP]

**Root cause (verified).**
- Nothing looks at the tag structure around a word:
  - `sentTextIssues` (studio/script.ts:640) checks only span and call byte limits.
  - `wrapForSpeech` passes explicit tags through verbatim (studio/script.ts:601–608).
  - The name checks run after the audio exists.
- The built-in way to keep a name out of `<slow>`, `renderWrapper.exemptTerms`, leaves the **whole sentence** unwrapped (`named(sentence)`, studio/script.ts:555). That is why the `</slow>Name<slow>` lift habit appeared, and every lift is a span seam.

**Recommendation.** A pure `lintSpeechMarkup(text, ctx)` in `studio/markup-lint.ts`, shared by the service and the app. It runs on both the authored text and the text as sent, after wrapping and respelling, so a seam the wrapper creates is caught too. A *lift* is `</T>X<T>` for the same paired tag T, where X has 1–4 words and no sentence end.

| Rule | Blocks spending? | Brief example | Suggested fix |
|---|---|---|---|
| `lift_leading`: a line starts (after any `[direction]`) with 1–4 words, then `<T>` | yes | L42/49/76/83/101 `Vraska<slow>…` | Move the tag before the name: `<slow>Vraska …` |
| `lift_midline`: any lift | **yes** | `…told </slow>Vraska<slow> that…` (Vraska: 48) | Delete the inner `</slow><slow>` pair |
| Aggravators on a lift: `possessive`, `punctuation` within 1 character of a seam, `list` (2 or more lifts joined by `,`/`and`/`or`) | (raise severity in the report) | L113 `Ranna </slow>Bell-er-in's<slow> house`; L35, L71 | Rejoin the whole list or possessive into one span |
| `dashed_respelling`, tier A: a token that is exactly one of the show's respelling alternatives | yes at a seam, otherwise warn | `OO-gin`, `Bell-er-in's` | Write the **term** (`Ugin`, `Beleren's`) so the current pick applies when the line is sent |
| `dashed_respelling`, tier B: an unknown hyphenated token with a run of 2+ capitals | warn | | Audition the joined form. Never guess |
| `stale_respelling`: a non-chosen alternative, with or without a dash (shared with #2) | yes | `UhJahnee` after the AhJahnee pick | Write the term |

Tier B leaves ordinary hyphenated words alone (`well-known`, `day-to-day`).

**Where it runs:**
- `prepare_episode`, its draft update and `get_episode` return non-blocking `markupFindings`, `suggestedText` per line, and a `markupSummary`. The summary should reproduce Pod Bot's 121 / 85 / 66 / 190 / 5 counts on the v4 script, which validates the rules.
- `generate_episode`, `quote_episode` and `request_line_retake` refuse with `markup_seams` while a blocking finding sits on a line to be queued. The refusal comes before any spend. `acceptMarkup: lineId[]` overrides it per line.
- A standalone read tool, `lint_script_markup {script, showId}`, checks a draft before prepare.
- Later, the app shows the count and the fixes in the production panel.

**Auto-fix:** suggested, never applied. Prepare is idempotent on the script bytes, and the script is Pod Bot's. Each fix is linted again to prove it clears the finding, adds no seam, and changes no spoken word except swapping a respelling for its term.

**Risks:**
- A genuinely hard name rejoined into `<slow>` is drawn out a little. The evidence says the seam costs more, and `acceptMarkup` covers deliberate cases.
- Hyphenation false positives, which tier B's warn-only level contains.

**Tests:**
- One fixture per rule from the brief's lines.
- Negatives: `<emphasis>Now</emphasis>`, `</slow><soft>`, hyphenated words, and `wrapForSpeech`'s own output, which must lint clean.
- Fix idempotence.
- The gate refuses and creates zero jobs or reservations; the override passes.
- The tool-list snapshot.

**Alternatives and why this won:**
- *Severity.* Opus made a plain mid-line lift a warning only. I raised it to blocking: Vraska has an ordinary spelling and was still the name flagged most for pauses, and 41 of 42 pause notes sat on lift lines.
- *Advisory only* (GPT). Rejected because the brief asks to stop these *before credits are spent*, and a skippable warning is what v4 already had in practice.
- *A word-level `exemptTerms`* (Opus considered it). Rejected because it would generate the same seams automatically.
- *A pause detector after the audio exists.* It spends first. It's worth adding later as a second net, using word timings from the line checks.
- *Silently fixing inside `wrapForSpeech`.* Rejected: no silent rewrites of the script.

## 2. Stale respellings after a pick changes [TOP]

**Root cause (verified). An old form survives in three ways:**
- **(a) The episode's snapshot.**
  - An episode copies the show's picks at prepare (service/production.ts:737).
  - Only the draft update refreshes that copy (production.ts:807), and it refuses once generation has started.
  - Every retake sends the copy: `ep.pronunciations` at service/takes.ts:553 (OpenAI and xAI) and :565 (Fish).
  - So after Ajani changed to AhJahnee, a retake of a line written "Ajani" could still send UhJahnee, silently. This plausibly explains L71, and all three agents found it.
- **(b) Respellings written into the text** (`Bell-er-in`). Substitution only matches the term (studio/pronunciation-binding.ts:59), so a written-in respelling never follows a pick.
- **(c) Old takes.** Nothing compares a take's sent text (`jobs.args.text`) with the current pick. The recognizer can't hear `OO-gin` vs `OOgin`.

**Recommendation:**
1. **Retakes bind the live show picks** (`pronunciationSnapshot(ep.show.id)`) and refresh the episode's copy in the same transaction, so `get_episode` previews match.
   - Opus objected that this would change what a repeated request key replays. It doesn't: a repeat is matched on the stored job's text and direction (`sameRequest`, takes.ts:213) and returns the existing take, which was never re-sent.
   - The job's stored args already record what was sent.
2. **A read tool, `list_stale_pronunciations {showId | episodeId, terms?, cursor?}`.** It is a SQL and string scan over every episode's adopted takes and draft text, with no audio work and no credits. Each item is `{episodeId, lineId, jobId, term, chosen, found, where: 'line-text' | 'sent-text' | 'episode-snapshot', suggestedText}`, followed by `retakeSet: [{episodeId, lineIds}]`.
   - Matching is exact, dash included, on whole words, with `'s` and `’s` allowed.
   - Unused alternate takes are listed separately, so they don't add retakes.
3. **The `select_show_pronunciation` reply** (and the owner route) adds `affected: {episodes, lines}` from the same scan, so changing OO-gin to OOgin immediately reports L2, L3, L8, L27, L54, L66, L99, L104, L116 and L118.

**Auto-fix:** suggested. `suggestedText` writes the **term** (`OO-gin` → `Ugin`), so the next pick change carries itself. Retakes are never queued automatically, because they spend credits.

**Risks:**
- An alternative that collides with a real word; matching is whole-word and alternatives are names.
- Takes from before stored args report `line-text` only.
- A retake now sounds different from untouched lines that kept the old pick. That is the point, and the audit lists the rest.

**Tests:**
- Pick `OO-gin`, generate two episodes, re-pick `OOgin`: both are listed. A term line shows `sent-text`; a written-in line shows `line-text` with a suggestion.
- A retake now sends `OOgin`, and a replayed key still returns the original take.
- The v4 case: L71 `UhJahnee` after AhJahnee.
- `affected` counts and pagination.

**Alternatives and why this won:**
- *An explicit `refresh_episode_pronunciations` tool* (Opus). It's another step to forget, and forgetting it is exactly how L71 happened.
- *A batch preview that rebinds only the affected terms* (GPT). Sound but heavier (4–5 days); a later option.
- *Extending `list_name_occurrences`.* It covers one episode, runs the slow recognizer, and can't tell the spellings apart.

## 3. Model-aware directions

**Root cause (verified).** In service/takes.ts:570–579:
- When Fish's live `text_to_speech` schema has no `instructions` property, only a bracket-only direction is allowed (it's prefixed to the text).
- Anything else throws a plain error, one retake at a time. It's free, but the caller learns the rule by failing.
- `get_provider_capabilities` returns the raw schema, `list_line_takes` doesn't name the model, and the app's estimate checks inline rules for xAI only.

**Recommendation.** A pure `directionSupport(provider, model, liveSchema)` → `{mode: 'instructions' | 'inline', inlineTags, pairedTags, example}`. It is computed from the live schema, so a future Fish model with `instructions` upgrades automatically.
- It is reported in the Fish entry of `get_provider_capabilities`, in `list_line_takes` and in `get_episode` lines, and the app's retake panel shows "This model takes inline tags like [tender]".
- The retake refusal becomes a typed `Invalid` with code `direction_needs_inline_tags` and `{model, mode, suggestedDirection}`, and still queues nothing.
- `suggestedDirection` is filled only for a 1–3-word cue (`conversational` → `[conversational]`). Multi-part prose like L102's gets `null`, leaving the caller to write `[tender]` plus `<soft>…</soft>`.

**Auto-fix:** suggested in the refusal.

**Risks:** a suggested tag Fish doesn't recognize. It's the same risk as tags Pod Bot already writes.

**Tests:**
- Schemas with and without `instructions`.
- The six v5 lines as fixtures (L29/L64 conversational, L34 measured, L102 → null).
- Zero jobs or reservations on a refusal.
- The estimate and the retake path agree.

**Alternatives and why this won:**
- *Applying short directions automatically* (Opus). It's safe for one word, but it is still a silent rewrite of what's sent. The typed suggestion costs one round trip, and with the capability known up front even that shouldn't happen.
- *A batch `preview_line_retakes`* (GPT). Useful, and it pairs with #1's lint, but it's M effort for a failure that is already free. It's the follow-up if retake batches grow.
- *Translating prose into tags with a language model.* Not deterministic, and it adds a dependency.

## 4. Music loop restarts

**Root cause (verified by all three).**
- A bed longer than its region is cut into pieces at a fixed step. They overlap by `CUE_MUSIC_DEFAULTS.loopCrossfade = 0.25` s (studio/episode-project.ts:153, 472–477).
- Round 4's quiet-point search (studio/music-loops.ts) chooses where the music **source** loops, never where the seam falls on the timeline. So joins land mid-line (L72, L79).
- All three mix kernels already do equal-power splices up to 10 s, so no kernel change is needed.

**Recommendation (a layout change):**
1. **Default crossfade of 4 s** for beds of 16 s or more (`min(4, available/3)`). Shorter loops keep 0.25 s, and an explicit `loop xfade N` wins.
2. **Snap to a line gap.** In `place()`, which runs after the lines under the bed are laid out, each seam may move up to `min(15 s, 15% of the piece)` **earlier**, to the latest point where the crossfade's midpoint sits in a gap of at least 0.4 s between voice clips. A `[GAP]` is preferred. With no gap in the window, the seam keeps its place and still gets the 4 s crossfade. `musicUps` reads the real piece offsets.
3. **Report joins:** `musicLevels[].loop.joins: [{from, to, at, crossfade, snapped, underLine}]`.
4. **Existing heads:** `audit_episode_audio` flags a join under 1 s that overlaps a line, and suggests the ready `{kind: "crossfade", from, to, seconds: 6}` op, which is Pod Bot's L72/L79 fix.

**Versioning:** record `loopLayout: 2` at prepare, for new episodes only. A changed piece count would make retake carry-over (`rebaseGeneration`) fall back to an owner-reviewed merge, so existing episodes must keep their layout.

**Auto-fix:** applied to new layouts; the op is suggested for existing ones.

**Risks:**
- A long crossfade can smear rhythmic beds; `loop xfade` overrides per cue.
- A long stretch of dialogue with no gap keeps the arithmetic seam.

**Tests:**
- A 275 s bed under L72/L79-shaped lines snaps both seams into gaps.
- No gap in the window keeps the seam.
- An explicit `loop xfade 0.25` is honored.
- `loopLayout: 1` episodes are byte-identical (golden).
- `musicUps` on pieces of different lengths.
- The kernel parity goldens.

**Alternatives and why this won:**
- *Crossfade only, 6 s* (GPT). Simplest (S), but a blend under dialogue is still audible on contrasting material, and the line times are already known.
- *Snap only.* A dry 0.25 s jump in a pause is still a jump.
- *Beat detection.* There is no sample data at layout time.

## 5. Ad-break helper

**Root cause (verified).** The helper already exists: `adWarnings` (service/ad-segments.ts) has the 12-minute cap and the 3-minute tail, and runs in `get_episode` and `get_render`. Three things failed:
1. **Markers are absolute seconds that nothing moves.** `EpisodeMarker.at` (studio/model.ts:28) is set once by the layout.
   - `propose_sync_edits` has no marker op.
   - `mergeTimeline` merges only title, episode and provenance (studio/sync-merge.ts:94–96), and markers ride along with whichever side's header wins.
   - **My Dec 1 retake carry-over has the same gap** (`rebaseGeneration`, studio/sync-rebase.ts:112): it takes the generation's markers when the head never changed them, or keeps the head's markers *unshifted* while the clips around them shift. That is not worse than before, but it should be fixed first.
2. **The 12:42 warning measured the generated layout,** not the head that ships.
3. **A segment over the cap only gets "add a break".** Jace 3 needs a *move*: break 1 must land between **11:03.5 and 12:00** to keep both of the first two segments at or under 12 minutes (break 2 is at 23:03.471).

**Recommendation:**
- **Phase 1 (M, about 2 days):**
  - `rebaseGeneration` shifts head markers with the same `shift()` as the clips.
  - `mergeTimeline` merges `markers` three ways, by id.
  - `propose_sync_edits` gains `{kind: "marker", id, afterLine | at}`, `add` and `remove` ops, undoable like any other edit.
  - `get_sync_version` and `prepare_sync_episode` return the markers and `adSpacing` measured **on the head**.
  - `adWarnings` tries moving a neighbouring break before adding one. It ranks legal moves by squared distance from a new `targetSegmentMinutes: 10`, then by natural seam. For Jace 3 that is about 11:56 / 11:08, with no break after 51:51. A break-free episode over the cap gets a planned set.
- **Phase 2 (M, 2–3 days):** markers anchored to lines: `anchor: {clip, edge, offset}`, with a pure `resolveMarkers(project)` after every applied edit, rebase and publish. Then a timing edit on L26 moves `ad-1` with it. `prepare_sync_episode` backfills anchors on existing heads by matching marker ids against the generation, which repairs Jace 3's stale times without hand work, and reports any it can't match.

**Auto-fix:** shifting, merging and the anchor backfill are applied, because they restore the intended times. Moving a break is suggested as a ready-to-send marker op, because placement is Josh's call.

**Risks:**
- A new optional project field, which leaves existing hashes unchanged.
- A marker whose line was removed keeps its last time and is reported.
- The MCP snapshot changes.

**Tests:**
- A retake that grows before L27 shifts the breaks after it.
- A marker edit on the head survives a rebase.
- Three-way marker merge, including conflicts.
- The marker op applies and reverts.
- The Jace 3 fixture (54:51.441, five breaks) suggests moving break 1 into [11:03.5, 12:00].
- The tail guard.
- The player and the export read the same times.

**Alternatives and why this won:**
- *Shift in rebase and merge only* (Gemini). That is the right first step, but a timing edit still strands a marker, hence phase 2.
- *Anchors first, as one L task* (Opus, GPT). Correct, but it delays the cheap fix for gaps that just shipped.
- *Fixing exports only.* The player and the next export go stale again.
- *Moving breaks automatically.* That's an editorial choice.

## 6. Empty review notes

**Root cause (verified).** Josh's notes are the owner listen marks in `review.markers` (`studio/review.ts` capture, `captureNote` in studio/sources-review.ts), not the agent notes in `service/review-notes.ts`, which already require a comment.
- Every tap makes a new note with `comment: ''`. That produced the 11 empty notes on L80.
- The Review list shows them all as "Fix" (studio/app.contract:1245–1259).
- They can only be deleted one at a time.
- `get_sync_version` notes (service/sync-api.ts:296) and `get_episode` feedback return them unfiltered.

**Recommendation:**
- **App.** When empty notes exist, the Review header shows "20 without comments · Hide · Dismiss all".
  - **Hide** is a per-device view filter.
  - **Dismiss all** is one undoable `deleteEmptyNotes(source)`, using the existing delete tombstones in a single revision, so it syncs and undoes atomically.
  - Filtering never changes what syncs: a note that gets a comment later still arrives.
- **Agents.** Each note carries `empty: boolean`. Note reads return `counts: {total, commented, empty}` and `emptyClusters: [{lineId, at, count, ids}]`, and accept `commentedOnly`. Pod Bot reads the commented notes and still sees "20 empty flags in 2 clusters". A cluster can itself mean "something's off near 40:35".
- **Merging rapid taps** (a new empty tap within 1.5 s of one on the same clip extends that note instead of adding one) is **optional, pending Josh's OK**. It changes how capture behaves.

**Auto-fix:** none.

**Risks:**
- An empty flag can carry meaning; the default read keeps them, and clusters summarize them.
- A comment typed on another device while Dismiss all runs; versioned tombstones resolve it.

**Tests:**
- Counts, clusters and the filter on v4-shaped fixtures (ids 70–80 on L80; ids 12–15 on L12).
- Dismiss all, then undo, restores all 20 and touches no commented note.
- A late comment syncs through the filter.
- If taps are merged: 11 taps in 4 s give 1 note, and taps 3 s apart give 2.

**Alternatives and why this won:**
- *Filter only* (GPT). It doesn't give the bulk dismiss the brief asks for.
- *Merging taps automatically at capture* (Gemini). It changes capture without asking.
- *Refusing empty notes.* It breaks hands-free Fix marking from the Live Activity.
- *An owner MCP tool that dismisses on the server* (Gemini). It isn't needed: the app's undoable action syncs.

---

**One line:** lint every name lift before any spend and suggest the rejoin; make retakes use the live picks and audit the show for old forms; say up front when a model takes only inline tags; give loop seams a 4 s crossfade in a line gap; carry markers through rebase and merge (anchoring them to lines next) with move-first ad advice; and give empty notes Hide, an undoable Dismiss all, and a filter for agents.
