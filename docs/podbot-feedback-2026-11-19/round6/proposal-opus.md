# Round 6 proposal (Opus): six issues from Jace 3 v4/v5

Design only. I read the code and ran nothing that changes state. File:line references are to the working tree on Dec 1.

**Two findings that change the framing:**
- **#2:** an episode captures the show's pronunciation picks once, at prepare, and every retake sends that old copy.
- **#5:** episode markers are absolute seconds that no edit moves.

---

## 1. Pre-render markup lint [TOP]

**Root cause in code**
- Nothing in the code looks at tag structure around words:
  - `tagSpans`/`sentTextIssues` (studio/script.ts:618–658) only measure span bytes.
  - `respellForSpeech` (studio/pronunciation-binding.ts:59) only substitutes renderings.
  - `list_name_occurrences` (service/name-clips.ts:280) only locates names after audio exists.
- The built-in way to keep names out of `<slow>`, `renderWrapper.exemptTerms`, exempts the **whole sentence** (`named(sentence)`, script.ts:555). That is why Pod Bot hand-wrote `</slow>Name<slow>` lifts. Each lift is a span seam, and the seams are where the 0.46–0.98 s gaps fall.
- `plan.issues` blocks generation (service/production.ts:1470), so the lint can't simply be added to the issues.

**Design:** a pure module, `studio/markup-lint.ts`, shared by the service and the app like `wrapForSpeech`.

```ts
type MarkupFinding = {
  rule: 'lift-leading'|'lift-possessive'|'lift-punctuation'|'lift-list'|'lift-midline'
      | 'dashed-respelling'|'stale-respelling'|'seam-density';
  severity: 'seam' | 'warn';            // seam = predicts an audible break; gates spending
  lineId: string; speaker: string; start: number; end: number; excerpt: string;
  term?: string; entryId?: string;      // when the token is a show term or one of its alternatives
  fix: {text: string; summary: string} | null;   // whole replacement line text
};
lintMarkup(lines: ScriptLine[], ctx: {pronunciations: PronunciationEntry[]; wrapper: RenderWrapper | null})
  → {findings: MarkupFinding[]; summary: {lines, tagged, withLifts, liftTokens, leading, dashed}}
```

`summary` reproduces Pod Bot's counts (121 / 85 / 66 / 190 / 5), which lets us check the lint against the v4 script.

**Rules.** A *lift* is `</T>X<T>` for any paired tag T, where X has at most 4 words and no sentence end.

| Rule | Sev. | Match | Brief example | Suggested fix |
|---|---|---|---|---|
| `lift-leading` | seam | `^(\s*\[[^\]]*\])*\s*(\p{L}[\p{L}’'-]*(\s+\p{L}[\p{L}’'-]*){0,3})\s*<slow>` | L42/49/76/83/101 `Vraska<slow>…` | Move the tag to the start: `<slow>Vraska …` |
| `lift-possessive` | seam | X ends in `'s`/`’s` | L113 `Ranna </slow>Bell-er-in's<slow> house` → heard "Rana, Bellerin's house" | Rejoin: `Ranna Beleren's house` in one span |
| `lift-punctuation` | seam | `[,;:—–]` within 1 char of a lift seam | `Jace,</slow> Vraska<slow>` | Rejoin, keeping the punctuation inside the span |
| `lift-list` | seam | ≥2 lifts within 8 words, joined by `,` / `and` / `or` | L35, L71 | Rejoin the whole list into one span |
| `lift-midline` | warn | any other lift | `the </slow>Vraska<slow> plan` (Vraska has 48) | Remove the `</slow>` `<slow>` pair |
| `dashed-respelling` | seam if at a seam, else warn | `\p{L}+(-\p{L}+)+` that is exactly an entry's alternative rendering, or has a segment of ≥2 capitals | `OO-gin`, `Bell-er-in` | Write the **term** (`Ugin`, `Beleren`) so the chosen respelling applies at send. With no matching entry, join with case kept: `OOgin`, `Bellerin` |
| `stale-respelling` | seam | an alternative's rendering that is not the chosen one (see #2) | `OO-gin` after the OOgin pick | Write the term |
| `seam-density` | warn | >2 lift seams in one line | most of the 66 lines | summary only |

The capitals test leaves `well-known` and `twenty-one` alone. If X isn't a show term, the message says: "an ordinary spelling gains nothing from a lift; the seam is the pause". That is the Vraska lesson.

**Where it runs:**
1. **Replies.** `get_episode` and `prepare_episode` (including the draft update by `episodeId`) add non-blocking `markupFindings` and `markupSummary`.
2. **`generate_episode` and `quote_episode`** refuse with code `markup_seams` while any `seam` finding sits on a line to be queued. `acceptMarkup: true | lineId[]` overrides. The refusal comes before any spend.
3. **`request_line_retake`:** the same gate on `input.text`, before `speechArguments` (service/takes.ts:565). Most of v5's spend was retakes.
4. **Standalone `lint_script_markup {script, showId}`** (read scope) returns findings and a `fixedScript`, for drafting before a prepare.
5. **App (phase 2):** the count and the suggested text in the production panel.

**Auto-fix:** suggested, never applied. The script is Pod Bot's, and prepare is idempotent on the script bytes (production.ts:706–724). Every fix is re-linted, to prove it clears its own rule and adds no seam.

**Effort:** M, 2–3 days.

**Risks:**
- Intentional lifts on genuinely hard names; `acceptMarkup` per line covers them.
- Rejoining slows a name slightly. The evidence says the seam costs far more.

**Tests:**
- one fixture per rule, taken from the brief: L113 hits possessive and dashed; the five leading lines; an L35-style list;
- negatives: hyphenated words, `<emphasis>Now</emphasis>`, and `wrapForSpeech`'s own output, which must lint clean;
- each `fix.text` lints clean and changes no spoken word except the canonical term;
- the gate refuses and spends nothing, and `acceptMarkup` passes;
- the tool-list snapshot.

**Alternatives rejected:**
- **A word-level `exemptTerms`.** It would generate exactly these seams automatically.
- **A post-audio pause detector** using the line-check word timings. It comes after the spend, so it's a good follow-up, not the gate.
- **Auto-applying fixes.** It silently rewrites the script and breaks idempotency.

---

## 2. Stale respellings after a pick changes [TOP]

**Root cause in code. Three ways an old form survives:**
- **(a) Literal respellings in the text** (L113's `Bell-er-in`). `respellForSpeech` only matches the **term** (pronunciation-binding.ts:59–93), so a literal respelling never follows a pick.
- **(b) The episode snapshot.**
  - `Episode.pronunciations` is captured at prepare (production.ts:737) and refreshed only by `updateDraft` (production.ts:807), which refuses once generation has started.
  - Every retake then sends the **snapshot**: `speechArguments(…, ep.pronunciations)` for Fish (takes.ts:565–567) and `enqueue(…, ep.pronunciations)` for the others (takes.ts:553).
  - So after the pick changed to AhJahnee, a retake of a line that says "Ajani" could still send UhJahnee. This plausibly contributed to L71, and the bug is silent.
- **(c) Old takes.** Nothing compares a take's sent text (`job.args.text`, read at production.ts:883–885) with the current pick.

**Design:**
1. **`list_stale_pronunciations {showId | episodeId, terms?}`** (read scope). Pure SQL plus a string scan, over each episode's **adopted** takes. Each item is:
   ```ts
   {episodeId, episodeTitle, lineId, speaker, jobId, takeCreated, term, entryId,
    chosen: "OOgin", chosenAt, found: "OO-gin",
    where: 'line-text' | 'sent-text' | 'episode-snapshot', suggestedText: string | null}
   ```
   - `line-text`: the take or script text holds a non-chosen alternative. The match is exact, dashes included: `OO-gin` ≠ `OOgin`.
   - `sent-text`: the job sent a rendering that is no longer chosen.
   - `episode-snapshot`: the captured rule differs from the pick, so future retakes would send the old form.

   Plus `retakeSet: [{episodeId, lineIds}]`, paged at 200 episodes.
2. **`select_show_pronunciation`'s reply** adds `affected: {episodes, lines}` from the same scan.
3. **`refresh_episode_pronunciations {episodeId, expectedRevision}`** (propose scope) re-snapshots the picks for a generated episode. Recorded audio is untouched and nothing is spent. It is logged in agent activity.
4. **The #1 `stale-respelling` rule** stops a retake from reintroducing `OO-gin`.

**Auto-fix:** `suggestedText` writes the **term** (`OO-gin` → `Ugin`), not the new respelling, so the next pick change propagates by itself. It is suggested only, because a retake spends credits.

**Effort:** M, 2–3 days.

**Risks:**
- An alternative could collide with a real word. Matching is whole-word, and alternatives are names.
- Old takes with no stored args report `line-text` only.

**Tests:**
- Two episodes: pick `OO-gin`, generate, re-pick `OOgin`. Both episodes are listed, a term line shows `sent-text`, and a literal line shows `line-text` with a suggestion.
- A retake after the pick sends the old form until a refresh, then the new one.
- `affected` counts.

**Alternatives rejected:**
- **The recognizer's `promptedHeard`.** It can't hear OO-gin vs OOgin.
- **Auto-queueing retakes.** It spends without consent.
- **Silently using the live pick in retakes.** It changes what a requestKey replays.

---

## 3. Model-aware directions

**Root cause in code:** service/takes.ts:570–578.
- If the live `text_to_speech` schema has `instructions`, the direction goes there.
- If the direction is only `[tag]` groups, it is prefixed to the text.
- Anything else throws "needs inline delivery tags". That is free, but found one retake at a time.

Nothing exposes the capability beforehand:
- `get_provider_capabilities` (mcp/tools.ts:213) returns the raw schema;
- `list_line_takes` says nothing;
- the app's `speechEstimate` (studio/provider-estimate.ts) has the inline rule for xAI only.

**Design:**
1. **One helper,** `directionSupport(schema) → {freeformDirection: boolean, inlineTags: true, via: 'instructions' | 'inline'}`. It is used by takes.ts, `list_line_takes` and `get_episode` lines (`delivery`), the Fish entry of `get_provider_capabilities`, and the app's retake panel ("This model takes inline tags like [tender]").
2. **Short directions are wrapped.** A direction of 1–3 words with no sentence punctuation is sent as tags (`conversational` → `[conversational]`; `tender, quiet` → `[tender] [quiet]`). The reply reports `directionSent`.
3. **Longer directions** still refuse, now with `code: "direction_needs_inline_tags"` and a `suggestion` from a tiny explicit lexicon: soft/quietly → `<soft>`, slow/slowly → `<slow>`, stress "X" → `<emphasis>X</emphasis>`, whisper → `[whispering]`.

**Auto-fix:** short directions are applied and reported; longer ones are suggested in the error.

**Effort:** S, 1 day.

**Risks:**
- A one-word tag Fish doesn't recognize. This is the same risk as the tags Pod Bot already sends.
- The lexicon must stay small.

**Tests:**
- schema with and without `instructions`;
- the v5 fixtures: L29/L64 `conversational`, L34 `measured`, L102 `tender` + `<soft>`;
- a long direction refuses with a suggestion and queues nothing;
- `directionSupport` parity between takes and the estimate.

**Alternatives rejected:**
- **LLM translation of prose into tags.** It is non-deterministic and adds a dependency.
- **Sending prose unbracketed.** It would be spoken aloud.

---

## 4. Music loop restarts

**Root cause in code:**
- A bed longer than its region is cut into pieces at a fixed `step = available − seam` (studio/episode-project.ts:472–477). Each piece overlaps the last by `CUE_MUSIC_DEFAULTS.loopCrossfade = 0.25` s (episode-project.ts:153).
- R4's `loopRegion`/`snapSeam` (studio/music-loops.ts:154–233) picks a quiet **source** point, but the seam's **timeline** position is never considered. It lands mid-L72 and mid-L79.
- 0.25 s from the region's end back to source 275 s is a jump to a different musical place.

**Design (layout, in `place()`):**
1. **Default `loopCrossfade` 0.25 → 4 s** equal-power, clamped to `available/4` and `MAX_SPLICE`. An explicit `loop xfade N` (script.ts:468) still wins.
2. **Snap to a line gap.** For each piece boundary, the seam may come up to 20 s **earlier** (a loop can always play less of its region). Choose the latest time whose crossfade **midpoint** sits in a gap of ≥ 0.4 s between voice clips. The bed is placed at its stop cue, after the lines under it are laid out (episode-project.ts:585, 645), so `segments` already hold them. With no gap in the window, keep the arithmetic seam, still with the 4 s crossfade. `splice.from/to` and `clock` already support pieces of varying length.
3. **Report it.** `musicLevels[].loop.seams: [{at, crossfade, underLine: lineId | null, snapped}]`.
4. **Existing heads.** `audit_episode_audio` adds `loop_seam_under_speech` for a music clip boundary with a splice under 1 s that overlaps a voice clip. It suggests the existing `{kind: "crossfade", from, to, seconds: 6}` op (studio/mix-edits.ts:87), which is Pod Bot's manual fix.

**Versioning:** capture `loopLayout: 2` at prepare for new episodes only. A changed piece count makes `rebaseGeneration` return null (sync-rebase.ts:39) and falls back to an owner-reviewed merge, so old episodes must not re-layout.

**Auto-fix:** the layout is applied to new episodes; for existing heads, the crossfade op is suggested.

**Effort:** M, 2–3 days.

**Risks:**
- Long crossfades can smear strongly rhythmic beds; `loop xfade` overrides per cue.
- `musicUps` must map through the real piece offsets.

**Tests:**
- seams fall in the 0.75 s gaps;
- no gap within 20 s keeps the arithmetic seam;
- an explicit `loop xfade 0.25` is honored;
- `loopLayout: 1` episodes stay byte-identical (golden);
- the audit finding on a synthetic 0.25 s seam under a line;
- re-run the kernel parity goldens. The kernels themselves are unchanged, because splices already exist.

**Alternatives rejected:**
- **Crossfade only.** A blend under dialogue is still audible on contrasting material, and snapping is cheap because the lines are known.
- **Snap only.** A dry 0.25 s jump in a pause is still a jump.
- **Beat or zero-crossing detection.** There is no sample data at layout time.

---

## 5. Ad-break helper

**Root cause in code. A spacing helper already exists:** `adWarnings` (service/ad-segments.ts:173–253), with a 12-minute max and `minTailMinutes: 3`, which is the "none in the last 3 minutes" rule. It runs in `get_episode` (production.ts:1116–1198) and `get_render` (renders.ts:989). What failed:
1. **Stale anchors.**
   - `EpisodeMarker.at` is absolute (studio/model.ts:28–34), set once by the layout (episode-project.ts:561–569).
   - `propose_sync_edits` has no marker op, and timing, split and remove ops never touch `project.markers`.
   - `rebaseGeneration` takes the **generation's** markers when the head never changed them (sync-rebase.ts:112–115). Those are laid out fresh and ignore every head edit. Otherwise it keeps the head's markers **unshifted**: the clips get `shift()`, the markers don't.
   - So exports (`readMarkers`, render-mix.ts:399) carried v3/v4 times.
2. **The 12:42 warning came from the wrong layout.** `get_episode` measures the generated layout, not the head that ships.
3. **Over-long segments only get `add`** (ad-segments.ts:196–225). For 12:36 followed by 10:28, the fix is to move break 1 about 40 s earlier (roughly 11:56 / 11:08). There is also no target cadence.

**Design:**
1. **Line-anchored markers.** Add `anchor?: {clip: string; edge: 'end' | 'start'; offset: number}` to `EpisodeMarker`. The layout sets `clip` to the line before the seam (segment id = `line.id`, episode-project.ts:626). A pure `resolveMarkers(project)` recomputes `at` from live anchors. It runs after every applied sync edit and rebase, and before publish, so the stored `at` is always current and native and old readers need no change.
2. **Backfill.** `prepare_sync_episode` copies anchors onto head markers without one, matching ids (`ad-1` …) against the generation, then resolves them. This fixes Jace 3's head with no hand work. Markers it can't match are reported in `markersUnresolved`.
3. **Marker op** in `propose_sync_edits`: `{kind: "marker", id, afterLine}`, `{kind: "marker", add: {kind: "ad_break" | "chapter", afterLine, label}}`, `{kind: "marker", id, remove: true}`. It applies and reverts like any other op.
4. **Better advice.**
   - `AdPolicy` adds `targetSegmentMinutes: 10`.
   - For a too-long segment, `adWarnings` first suggests `move` of the next (or previous) break to the natural seam nearest the balance point, when both segments stay within `[min, max]` and the tail ≥ `minTail`. Only then does it suggest `add`.
   - `adPlan: {breaks: [{afterLine, at, seam}], segments}` gives a fewest-moves layout: a small DP over seams, Σ(len − target)², with the moved count as the tiebreak.
5. **Spacing from what ships.** The `prepare_sync_episode` and `get_sync_version` replies gain `adSpacing` from the resolved head. It uses `Renders.adSpacing`'s seam logic, moved into ad-segments.ts.

**Auto-fix:** the anchor backfill is applied, because it restores the intended times. Break moves are suggested as ready-to-send marker ops; placement is Josh's call.

**Effort:** L, 4–5 days.

**Risks:**
- A project format field. It is optional, and absent fields keep their hashes, as with `markers` and `master` before.
- A marker whose anchor line was removed keeps its last time and is reported.

**Tests:**
- a timing edit of +5 s on L26 moves `ad-1` +5 s;
- a rebase with a longer retake shifts the breaks after it;
- a stale head gets backfilled;
- the marker op applies, reverts and handles overlaps;
- Jace 3's numbers (54:51, five breaks) suggest moving break 1 before L26 with every segment ≤ 12:00 and no break after 51:51;
- the DP respects `minTail`;
- `readMarkers` uses resolved times.

**Alternatives rejected:**
- **Re-deriving markers from each generation.** That's today's behaviour, and it ignores edits.
- **Fixing exports only.** The player and the next export go stale again.
- **Auto-moving breaks.** That's an editorial choice.

---

## 6. Empty review notes

**Root cause in code:**
- A listen mark is created with `comment: ''` (studio/review.ts:78–121 `capture`, through `captureNote`, sources-review.ts:55), and every tap is a new note: the 11 on L80.
- Nothing tells empty notes apart:
  - the Review list shows every marker, titled "Fix" (app.contract:1256);
  - `get_sync_version` notes (service/sync-api.ts:296–304) and `episodeNotes` (production.ts:1706) return them all.
- Owners delete one at a time (`deleteNote` / `undoNoteDelete`, sources-review.ts:82–88). The bulk-capable `dismiss` exists only for agent notes (review-notes.ts:136).

**Design:**
1. **Agent side.** Each note gets `empty: boolean` (trimmed comment ''). Lists also return `counts: {total, commented, empty}` and `emptyClusters: [{lineId, at, end, count, ids}]` (empty notes within 3 s on one clip). Input `comments: 'all' | 'commented'`, default `all`. Pod Bot asks for `commented` and still sees "20 empty flags in 2 clusters", in case a cluster means "something's off near 40:35".
2. **App.** The Review header shows "20 empty flags · Hide · Dismiss all":
   - **Hide** is a per-viewer view toggle.
   - **Dismiss all** is one undoable `deleteEmptyNotes(source)`, using the existing delete tombstones (`deleted`, `deletedOrder`), in one revision, so it syncs and undoes atomically.
3. **Prevention (phase 2).** A new empty mark on the same clip within 1.5 s of an empty mark made in the last 10 s extends that note's `end` instead of adding another.

**Auto-fix:** none. Dismissing is the owner's reversible action.

**Effort:** S–M, about 1.5 days.

**Risks:** an empty flag can carry meaning. The `all` default and the cluster summary keep it.

**Tests:**
- counts, clusters and the filter on v4-shaped fixtures (ids 70–80 on L80; 12–15 on L12);
- bulk dismiss then undo restores all 20 and touches no commented note;
- debounce: 11 taps in 4 s give 1 note, and taps 3 s apart give 2.

**Alternatives rejected:**
- **Refusing empty notes.** It loses Josh's quick "here" flag.
- **Auto-expiry.** It is silent data loss.
- **Server-side hiding by default.** It surprises agents that rely on positions.

---

## Summary

| # | Lives in | Fix | Effort |
|---|---|---|---|
| 1 | `studio/markup-lint.ts`: reply fields, `markup_seams` gate on generate and retake, `lint_script_markup` | suggested | M, 2–3 d |
| 2 | `list_stale_pronunciations`, `affected` on the pick reply, `refresh_episode_pronunciations` | suggested (write the term) | M, 2–3 d |
| 3 | `directionSupport(schema)`, short-direction wrapping, an error with a suggestion | applied ≤3 words / suggested | S, 1 d |
| 4 | `place()`: 4 s crossfade plus gap snap (`loopLayout: 2`), audit finding for heads | applied to new episodes / op suggested | M, 2–3 d |
| 5 | Anchored markers with `resolveMarkers`, backfill, a marker op, move-first `adWarnings` and `adPlan` | backfill applied / moves suggested | L, 4–5 d |
| 6 | Note `empty` flags and clusters, app Hide / Dismiss all, capture debounce | none | S–M, 1.5 d |

**One line:** lint lifts and dashes before any spend, write names as their terms and re-snapshot picks so a changed pick reaches every line, say up front when a model takes only inline tags, put loop seams on long crossfades in line gaps, anchor ad breaks and chapters to lines so edits can't strand them, and give empty notes a flag, a filter and a reversible Dismiss all.
