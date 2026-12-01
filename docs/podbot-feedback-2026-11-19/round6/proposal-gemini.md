# Round 6 Design Proposal (Gemini)

Design-only proposals for the six Jace 3 v4/v5 issues. Every root cause was verified against `service/` and `studio/`.

---

## 1) [TOP] Pre-render markup lint

**Root cause**
- `studio/script.ts:680-742` (`parseScript`) parses speakers/cues only; it never inspects inline tags or dashed respellings.
- `studio/script.ts:544-610` (`wrapForSpeech`) preserves explicit tags verbatim (line 603), passing `</slow>Name<slow>` and `Name<slow>` straight to Fish.
- `studio/script.ts:640-658` (`sentTextIssues`) checks only paired-tag size (`> FISH_TAG_SPAN_LIMIT`, 800 B) and `perCallTextLimit`; `Production.episode` (`service/production.ts:920-922, 959-967`) and `Takes.request` (`service/takes.ts:583-589`) call only `sentTextIssues`.
- `service/line-checks.ts:58-86` runs Whisper post-generation and compares spelling, not 0.46–0.98 s tag-seam pauses.

**Design & placement**
Add pure `lintSpeechMarkup(text, ctx)` in `studio/markup-lint.ts` (shared by service and app), wired into three pre-spend points:
1. **`prepare_episode` & `get_episode`** (`service/production.ts:920-975`): attach non-blocking `markupWarnings: MarkupFinding[]`, per-line `suggestedText`, and `markupLint: {high, warn, affectedLines}` so drafts still save and show fixes.
2. **`quote_episode`** (`service/credit-plan.ts`): echo `markupLint` alongside the cost quote.
3. **`generate_episode` & `request_line_retake`** (`service/production.ts:1470`, `service/takes.ts:583`): refuse any `severity: 'high'` finding with `422 markup_lint_blocked` (0 credits spent) unless `allowMarkupWarnings: true`.

```ts
type MarkupRule = 'slow_midline_lift' | 'slow_leading_lift' | 'dashed_respelling' | 'baked_respelling';
type MarkupFinding = {
  lineId: string; rule: MarkupRule; severity: 'high' | 'warn';
  span: {start: number; end: number}; matched: string;
  aggravators: ('possessive' | 'adjacent_punctuation' | 'name_list' | 'dashed_respelling')[];
  replacement: string; message: string;
};
```

**Exact lint rules (with brief evidence)**
1. **`slow_midline_lift` (`high`):** Same tag (`slow|soft|whisper`) closed and reopened around 1–4 words with no sentence terminator:
   `/(<\/(slow|soft|whisper)>)([\s,;:—–-]*)([^<>\n.!?…]{1,60}?)([\s,;:—–-]*)(<\2>)/gi` (`1 ≤ words(g4) ≤ 4`).
   Aggravators: `possessive` (`/[’']s\b/`), `adjacent_punctuation` (`[,;:—–-]` on either seam), `name_list` (`≥2` lifts in one clause or joined by `,`/`and`), `dashed_respelling` (Rule 3).
   - *L113:* `Ranna </slow>Bell-er-in's<slow> house` → `aggravators: ['possessive', 'dashed_respelling']`, `replacement: " Bellerin's "`.
   - *Vraska (48 lifts):* `...told </slow>Vraska<slow> that...` → `replacement: " Vraska "`.
   - *L35, L71 (lists):* `...between </slow>Vraska<slow>, </slow>Jace<slow>, and </slow>Ajani<slow>...` → `aggravators: ['adjacent_punctuation', 'name_list']`.
2. **`slow_leading_lift` (`high`):** Line (after optional `[direction]`) starts with 1–4 plain words immediately before `<slow|soft|whisper>` with no sentence break:
   `/^(\s*(?:\[[^\]\n]*\]\s*)*)([^<>\n.!?…]{1,50}?)\s*(<(slow|soft|whisper)>)/i` (`1 ≤ words(g2) ≤ 4`).
   - *L42, L49, L76, L83, L101:* `Vraska<slow> turned away.</slow>` → `replacement: "<slow>Vraska "`.
3. **`dashed_respelling` (`warn`; `high` inside a lift):** Two-tier detector avoiding normal English hyphens:
   - *Tier A (show memory):* hyphenated token (+ optional `'s`/`’s`) matching any `respelling` alternative in `show_resources` (`service/server.ts:130-138`).
   - *Tier B (phonetic heuristic):* `/\b(?:[A-Z]{2,}-[a-z]{2,}|[A-Za-z]{1,4}-[a-z]{2,3}-[a-z]{2,4})(?:['’]s)?\b/` minus stop-list (`day-to-day`, `up-to-date`, `face-to-face`, `son-in-law`, `step-by-step`, `end-to-end`, `one-on-one`).
   - *Evidence:* `OO-gin` → `"OOgin"` (or canonical `"Ugin"`); `Bell-er-in's` → `"Bellerin's"`.
4. **`baked_respelling` (`warn`):** Non-dashed token matching a show `respelling` alternative instead of canonical `term` (since `prepare_episode` only respells canonical spellings, `studio/pronunciation-binding.ts:59-99`).

**Auto-fix:** **Suggested only.** Composes per-line `suggestedText` (remove lift → pull leading name into `<slow>` → de-dash respelling, preserving case/`'s`). Notes that exempt names belong in `renderWrapper.exemptTerms` (whole-sentence unwrap, `studio/script.ts:555-597`). Applied explicitly via `prepare_episode {episodeId, expectedRevision, script}` (`service/production.ts:753`) or `request_line_retake`.

**Effort / risks / tests:** **M (2–3d).** Risks: hyphen false positives (Tier A + stop-list) and intentional tag switches (Rule 1 matches identical `</X>…<X>` only); `allowMarkupWarnings: true` bypasses the gate. Tests: `studio/tests/markup-lint.test.ts` (L113, Vraska lifts, L42/L49, L35/L71, `OO-gin`/`Bell-er-in's`, negatives `well-known`/`day-to-day`/`</slow><soft>`); `service/production.test.ts` (0-credit block).

**Alternatives rejected:** Silent rewrite in `wrapForSpeech` (violates no-silent-mutation); standalone tool only (easy to skip); post-render pause detection (spends credits first).

---

## 2) [TOP] Stale respellings after a pick changes

**Root cause**
1. `ShowResources.remember` (`service/show-resources.ts:92-116`) and `CreativeApi.select` / `POST /v1/shows/{id}/pronunciations` (`service/creative-api.ts:124-136, 194-197`) update `show_resources` without auditing existing episodes/takes.
2. `Production.prepare` (`service/production.ts:737`) freezes `episode.pronunciations`. `Takes.request` (`service/takes.ts:553, 567`) passes that frozen snapshot—not live `pronunciationSnapshot(ep.show.id)`—so retaking clean `"Ugin"` after `OO-gin` → `OOgin` *still* sends `OO-gin`.
3. `NameClips.list` (`service/name-clips.ts:98-231`) checks one episode via Whisper and prints current `rendering` (line 190) without comparing against `jobs.args.text` or `episode_takes.text`.

**Design & placement**
Pure matcher in `studio/pronunciation-audit.ts`, wired into three surfaces:
1. **Standalone MCP read tool `find_stale_pronunciations`** (`access: 'read'`, scoped to `{show}` or `{episode}`):
   - Input: `{showId: uuid, episodeId?: uuid, terms?: string[], includeDrafts?: boolean}`.
   - From live `ShowResources.read(showId)`, gathers each chosen entry's `expectedRendering` and all non-chosen `respelling` alternatives (`OO-gin`, `Bell-er-in`, `UhJahnee`) plus prior snapshot renderings.
   - Scans every non-deleted episode of `showId` (or `episodeId`), matching active `take.text` and `sentText` (`JSON.parse(job.args).text`, or `sentFishText` for drafts) via Unicode word boundaries (`studio/pronunciation-binding.ts:76`, allowing `'s`/`’s`):
     - `old_alternative_in_text`: catches baked `OO-gin` (L8, L54), `Bell-er-in` (L2, L3, L27, L66, L99, L104, L116, L118), `UhJahnee` (L71).
     - `old_alternative_in_sent_text` / `snapshot_drift`: catches clean-text lines whose adopted `job.args.text` or `episode.pronunciations` used an earlier pick.
   - Output: `{showId, memoryRevision, summary: {episodes, lines, terms}, items: [{episodeId, episodeTitle, episodeStatus, lineId, speaker, jobId, term, entryId, expectedRendering, foundRendering, reason, currentText, currentSentText, suggestedText}]}` (pure SQLite read, 0 credits).
2. **Inline `staleImpact` on `select_show_pronunciation` & `POST /v1/shows/{id}/pronunciations`** (`service/creative-api.ts:124-136, 194-197`): when `chosen` changes, attach `{term, previousRendering, newRendering, totalLines, affectedEpisodes: [{episodeId, title, lineIds}]}` immediately.
3. **Live picks on retakes (`service/takes.ts:553, 567`):** add `pronunciationSource?: 'show' | 'episode'` (default `'show'`), reading `production.pronunciationSnapshot(ep.show.id)` so retakes emit `OOgin`/`Bellerin`/`AhJahnee` immediately.

**Auto-fix:** **Suggested only.** Each item provides `suggestedText` (rewriting `foundRendering` → canonical `term` or `expectedRendering`, preserving case/`'s`). Never auto-retakes because retakes spend credits.

**Effort / risks / tests:** **M (2–3d).** Risks: short alternative colliding with an English word (whole-word boundaries on `notation: 'respelling'` only); tests expecting frozen snapshots on retakes (keep `'episode'` option). Tests: `studio/tests/pronunciation-audit.test.ts` (L8/L54, L27/L66 unslowed, v4 L71 `UhJahnee`, cross-episode); `service/creative-api.test.ts` (`staleImpact` + scope); `service/takes.test.ts` (live pick on retake).

**Alternatives rejected:** Extending `list_name_occurrences` (single-episode, slow Whisper, ASR normalizes `OO-gin`/`OOgin` identically); auto-queuing retakes (violates `service/creative-api.ts:329`).

---

## 3) Model-aware directions

**Root cause**
- `service/takes.ts:570-579`: Fish's `text_to_speech` schema lacks `instructions`, so `Takes.request` rejects any `direction` not matching `/^(?:\[[^\]\r\n]{1,120}\]\s*)+$/` with a raw `Error`.
- `service/provider-tasks.ts:180-199` (`get_provider_capabilities('fish')`) returns raw MCP schemas with no per-model metadata; `service/providers/capabilities.ts:87-96` puts OpenAI/xAI rules in prose `notes` only.
- `service/takes.ts:360-366` (`list_line_takes`) omits Fish `model` and direction mode; `service/mcp/tools.ts:709` leaves `direction` undocumented; `studio/provider-estimate.ts:9-20` validates `xai`/`openai` offline in UI but skips `fish`.

**Design & placement**
Add pure `modelCapabilities(provider, model, liveSchema?)` in `studio/model-capabilities.ts`:

```ts
type ModelDirectionCapabilities = {
  provider: 'fish' | 'openai' | 'xai'; model: string;
  directionMode: 'instructions' | 'inline_brackets';
  supportsFreeformDirection: boolean;
  supportsFreeTextBrackets: boolean; // true: fish/drama-3; false: fish/s2.1-pro, xai
  supportsPairedTags: boolean;       // true: fish/drama-3 (<slow>, <soft>, <whisper>, <emphasis>)
  inlineTagPattern: string; example: string;
};
```
(Upgrades dynamically to `'instructions'` if `liveSchema?.properties?.instructions?.type === 'string'`.)

1. **`get_provider_capabilities`** (`service/provider-tasks.ts:183-190`, `service/providers/capabilities.ts:45-97`): return `models: ModelDirectionCapabilities[]`.
2. **`list_line_takes`, `get_episode`, `prepare_episode`** (`service/takes.ts:360-366`, `service/production.ts:896`): expose `model` and `directionMode` per line/member.
3. **`request_line_retake`** (`service/takes.ts:570-579`, `service/mcp/tools.ts:709`): document `directionMode`; return typed `Invalid` (`422 direction_requires_inline_tags`, `details: {provider, model, capabilities, suggestedDirection}`)—0 credits spent.
4. **App offline validator** (`studio/provider-estimate.ts:9-20`): validate `fish` `direction` before POSTing.
5. **`prepare_episode` check** (`service/production.ts:920`): warn when paired tags (`<slow>`, `<soft>`, `<whisper>`) target `s2.1-pro`.

**Auto-fix:** **Suggested only, narrow.** For `drama-3` (`supportsFreeTextBrackets`), simple 1–3 word cues (`/^[a-zA-Z][a-zA-Z\s-]{0,39}$/`, e.g. `"conversational"`, `"measured"`) return `suggestedDirection: "[conversational]"`. Multi-clause/span prose like L102 (`"tender, softly on 'Thank you, Captain'"`) returns `suggestedDirection: null` so the caller writes `[tender]` + `<soft>…</soft>`.

**Effort / risks / tests:** **S (1–1.5d).** Risks: future Fish schemas (live schema wins; unknown Fish models default conservatively to `inline_brackets`). Tests: `studio/tests/model-capabilities.test.ts`, `service/takes.test.ts` (422 + 0 jobs queued + `list_line_takes` fields), `service/provider-tasks.test.ts`.

**Alternatives rejected:** Silent freeform-to-tag translation (L102/L95/L18 prove regex wrapping burns credits on mangled prompts); silently dropping `direction` (wastes credits).

---

## 4) Music loop restarts

**Root cause**
- `studio/episode-project.ts:153` sets `CUE_MUSIC_DEFAULTS.loopCrossfade = 0.25` (anti-click splice, too short for musical restarts).
- `studio/episode-project.ts:472-477, 490-528` (`place()`) tiles loops at rigid `step = available - seam`, ignoring speech `segments`.
- `studio/music-loops.ts:196-218` (`loopRegion()`) snaps only the *source* loop end (±0.5 s), so "Last and First Light" restarted at source 275 with 0.25 s joins mid-line on L72 (133→134) and L79 (134→135).
- All three mix kernels (`studio/mix-controls.ts:52, 58-66, 239-245`, `service/render-mix.ts:182-208, 282-287`, `AudioEngine.swift`) already support equal-power `splice` up to `MAX_SPLICE = 10` s—no kernel bump needed.

**Design & placement**
Layout-only change in `studio/episode-project.ts` + `studio/music-loops.ts`, reported via `service/production.ts:1034-1090`:
1. **Default musical crossfade (`studio/episode-project.ts:153, 472-475`):** keep `0.25` s for `< 16 s` loops, default full beds (`available ≥ 16 s`) to **`4` s** equal-power (`Math.min(4, available / 3)`). Explicit `loop xfade N` (`0..10`) overrides.
2. **Gap-aware snapping in `place()` (`studio/episode-project.ts:490-528`):** `place()` runs at `bed_stop` (line 585) or episode end (line 645), after spoken `segments` are placed. Replace fixed `i * step` with an iterative cursor `offset`: when `offset + available < span`, look backward up to `Math.min(15, available * 0.15)` s before `start + offset + available` for inter-line gaps `(seg[k].end, seg[k+1].start)`—preferring `[GAP]` / `[PAUSE ≥ 1.5 s]`, else the latest line gap—and trim outgoing `sourceEnd` so the 4 s crossfade centers on that gap (`offset += pieceLength - seam`). Opt out via `loop snap off` / `loopSnap: 'gap' | 'off'` (`loopEnd: 'file'` also disables gap snapping). Update `musicUps` `sources()` (`studio/episode-project.ts:378-386`) to read actual placed piece spans instead of uniform `i * step`.
3. **Report loop joins (`musicLevels[].loop.joins[]`):** `{fromClip, toClip, at, sourceEnd, crossfade, snappedToGap, duringLine}`.

**Auto-fix:** **Applied on fresh layouts** (published versions stay immutable). For already-published heads with `< 2 s` mid-line joins, emit `musicWarnings` (`music_short_loop_join`) with ready `{kind: "crossfade", from, to, seconds: 4}` op for `propose_sync_edits` (0 credits).

**Effort / risks / tests:** **M (2d).** Risks: fresh re-layouts shift loop points (`loop xfade 0.25 | loop snap off` restores legacy timing); guard `pieceLength >= seam + 0.05` (`studio/mix-controls.ts:66`). Tests: `studio/tests/music-loops.test.ts` (275 s bed over L72/L79 snaps 4 s splice to preceding gap; `< 16 s` stays 0.25 s; opt-outs; `musicUps` on variable pieces); `service/mix-render.test.ts` (constant-power parity).

**Alternatives rejected:** Crossfade without gap snapping (restart still bleeds under quiet speech); DSP beat-matching (heavy, brittle on ambient beds).

---

## 5) Ad-break helper

**Root cause (four linked gaps)**
1. **Stale rebase anchors (`studio/sync-rebase.ts:112-116`):** `rebaseGeneration()` copies `generation.markers` only if `same(head.markers, parent.markers)`; otherwise `head.markers` stays at unshifted v3/v4 absolute times instead of applying `shift(m.at)`.
2. **Merge clobber (`studio/sync-merge.ts:134-143`):** `mergeTimeline()` spreads `local` and never three-way merges `markers`, dropping updated generation markers.
3. **No marker edit op (`studio/proposals.ts:21-58`, `service/sync-api.ts:274-283`):** `propose_sync_edits` cannot add/move/remove markers, and `get_sync_version` omits `project.markers`—causing hand-patched exports and stale player times.
4. **Add-only cap warnings (`service/ad-segments.ts:9-18, 175, 184-213`):** For Jace 3's 12:36 seg 1 (+ 10:28 seg 2), `adWarnings` suggests `action: 'add'` (~6:18) instead of moving break 1 earlier to ~10:00–11:50; `AdPolicy` lacks `targetSegmentMinutes` (~10 min) and skips 0-break episodes.

**Design & placement**
1. **Fix marker rebase & merge (`studio/sync-rebase.ts:112-116`, `studio/sync-merge.ts:134-143`):** shift drifted `head.markers` by `shift(m.at)` (keeping `generation`'s exact time for untouched IDs); three-way merge `markers` by `id` in `mergeTimeline`.
2. **Add `marker` edit op & readback (`studio/model.ts`, `studio/proposals.ts:21-58`, `service/sync-api.ts:274-283`):** `{kind: 'marker', action: 'add' | 'move' | 'remove', id?, markerKind?: 'ad_break' | 'chapter', at?, label?, gap?}` in `propose_sync_edits` / `create_edit_proposal`, keeping player UI, `render_episode_mix`, `labels.txt`, `markers.json`, and YouTube chapters in sync. Return `project.markers`, `adSegments`, and `warnings` in `get_sync_version`.
3. **Move-first solver & cadence (`service/ad-segments.ts`):** add `targetSegmentMinutes` (default `10`) to `AdPolicy`. When `len > maxSegmentMinutes * 60`, **try `action: 'move'` first** if break `i` exists (`i < last`) and `seg.len + nextSeg.len <= 2 * maxSegmentMinutes * 60` (Jace 3: `12:36 + 10:28 = 23:04 ≤ 24:00`), picking the best `naturalSeam` keeping both segments in `[minSegment, maxSegment]` nearest `min(seg.start + targetSegment, (seg.start + nextEnd)/2)`. Fall back to `action: 'add'` otherwise, always enforcing `minTailMinutes` (none after 51:51 on 54:51). For 0-break episodes over cap, emit `ad_missing_breaks` with `planAdBreaks()`.

**Auto-fix:** **Rebase/merge marker shifting applied automatically;** break moves/adds **suggested** with ready `marker` ops (or draft `afterLine`).

**Effort / risks / tests:** **M (2.5–3d).** Risks: MCP snapshot + `service/sync-summary.ts` update; `shift(0) === 0` keeps 0:00 chapters fixed. Tests: `studio/tests/sync-rebase.test.ts`, `studio/tests/sync-merge.test.ts`, `service/ad-segments.test.ts` (Jace 3 54:51 fixture → `move` break 1, 51:51 tail guard, 0-break plan), `service/sync-edits.test.ts`.

**Alternatives rejected:** Standalone suggestion tool only (leaves rebase/merge drift and player desync unfixed); export-only marker derivation (breaks after timeline edits).

---

## 6) Empty review notes

**Root cause**
Note: `service/review-notes.ts:21` is *agent* notes (`add_review_note`), which already require `.trim().min(1)`. Josh's 20 empty notes live in **owner listen feedback**:
- `studio/review.ts:78-136` (`capture()` sets `comment: ''` at line 121) and `studio/sources-review.ts:55-81` (`captureNote`) append a marker on every tap—including Live Activity Fix (`studio/members-media.contract:107-115` → `studio/members-timeline.contract:155-166`)—with **no burst dedup**, creating clusters (11 empty flags at 40:35 on L80 ids 70–80; 4 on L12 ids 12–15).
- `studio/app-review.ts:93-97` auto-syncs empty notes to `POST /v1/episodes/{id}/feedback` (`service/http/owner-routes.ts:324`, `service/production.ts:256, 1610-1700` allows `""`).
- `studio/app.contract:1245-1259` has no hide-empty filter or bulk clear (`studio/sources-review.ts:82-87` is single-note only); `service/production.ts:986-990` (`get_episode.feedback`) and `service/sync-api.ts:296-304` (`get_sync_version.notes`) have no filter or empty count.

**Design & placement**
1. **Capture-time burst dedup (`studio/sources-review.ts:55-81`):** in `captureNote`, if an active empty point marker (`end === at`, `comment.trim() === ''`, same `kind`) exists within `2.0 s` of `marker.at`, reuse/focus it instead of appending.
2. **App / Player UI (`studio/app.contract:1245-1259`, `studio/sources-review.ts`, `studio/members-review.contract`):** when `emptyNoteCount > 0`, show a bar under Notes with a **Hide empty** toggle (`hideEmptyNotes`) and **Clear N empty** calling `deleteEmptyNotes(project.src)`—marking empty notes `deleted: true, version + 1`, pushing one undoable batch onto `deletedOrder` for single-tap **Undo delete**, and syncing withdrawals via `deliverNotes`.
3. **Service & MCP (`service/production.ts`, `service/http/owner-routes.ts`, `service/mcp/tools.ts`, `service/sync-api.ts`):** add owner route `POST /v1/episodes/{id}/notes/dismiss-empty` (and owner-only `dismiss_empty_notes {episodeId}`) calling `production.dismissEmptyNotes(id)` to withdraw empty `episode_feedback_v2` rows (bumping `version` + `seq` for `GET /notes`, `service/production.ts:1706`). Add `emptyFeedbackCount` and optional `commentedOnly?: boolean` (default `false`) to `get_episode` and `get_sync_version`.

**Auto-fix:** **Burst dedup (≤ 2 s) applied automatically** on capture; **bulk dismiss explicitly owner-triggered** and undoable (retained as `withdrawn` on server).

**Effort / risks / tests:** **S–M (1.5–2d).** Risks: never forbid empty notes on capture (hands-free Live Activity taps precede typing); concurrent comment vs bulk-dismiss across devices resolves via `version` (`service/production.ts:1659-1673`). Tests: `studio/tests/review.test.ts` (11 rapid taps → 1; `> 2 s` distinct; batch delete + undo); `service/production.test.ts` (`dismissEmptyNotes` idempotency, `seq`, `commentedOnly`); `studio/reviewflow.test.contract`.

**Alternatives rejected:** Requiring non-empty comments at capture (breaks hands-free Fix marking); hard-deleting rows (breaks multi-device `pullNotes` tombstones); modifying `service/review-notes.ts` (wrong store).

---

**Summary:** Gate Fish spend with a pure pre-render markup linter (#1), audit stale respellings on pick changes and use live picks on retakes (#2), expose and validate per-model direction capabilities up front (#3), default beds to 4 s gap-snapped equal-power loop crossfades (#4), fix marker rebase/merge drift with a `marker` edit op and move-first ad-break solver (#5), and dedup burst taps with hide/bulk-dismiss controls for empty owner listen notes (#6).
