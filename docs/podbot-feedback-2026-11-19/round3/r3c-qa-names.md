# R3c: ad-break spacing (#6), name checks (#7), agent pronunciation choices (#8)

Clone `as-r3c`. Fish was never called: tests use fixture Fish (in-memory MCP or a stub) and fixture
recognizers; the measurements use macOS `say` voices.

## What is real and what is partial

| Piece | State |
| --- | --- |
| #6 `adPolicy` on shows (`save_show`, owner route) | **Real.** Defaults 12 / 4 / 3 minutes; any subset saves; `null` restores the defaults. |
| #6 estimates at prepare | **Real.** Uses the voice's words per minute from its own generated history, else 150 wpm (× the member's `speed`), laid out by the app's own `episodeProject`, so pauses, `[GAP]`s, ad-break gaps and music one-shots count. |
| #6 exact segments after generation and on render | **Real.** From the generated layout (`get_episode`) and from the rendered mix (`get_render`). |
| #6 balancing suggestions | **Real**, snapped to line seams (episode) or to the ends of speech (render). |
| #6 app show settings for `adPolicy` | **Not done.** The app has no show-settings screen, so I did not build one. The owner route `POST /v1/shows/:id/settings` accepts `adPolicy`, so a later UI is one form. |
| #7a glossary prompt for whisper.cpp | **Real and measured.** It runs as a *second* pass, for names only. The verdict pass stays unprompted, because the measurements show the prompt also hides wrong names. |
| #7a better word times (DTW) | **Real and measured.** Not asked for, but the clips needed it: token offsets missed 3 of 12 names, DTW covered 12 of 12. |
| #7b name clips (`list_name_occurrences`) | **Real.** Signed, expiring WAV clips with 0.3 s padding, cut on request from the retained take. |
| #7b review list in the app | **Real.** Review › **Names to hear**. Each row plays only that name (`playPassage`). Run on the macOS host. |
| #7 names in the line-check result | **Real.** `names[]` per line, `names` totals, and a `name_mismatch` warn finding. |
| #7c phoneme comparison | **Skipped**, because no phoneme recogniser fits the image (see below). **Stress and phoneme checking is still done by ear.** The clips make listening fast, but nothing verifies stress automatically. |
| #8 agents select pronunciations | **Real.** Needs the generate scope and is resource-scoped. Agents cannot replace the owner's choice. The owner can override any agent choice. |
| #8 `chosenBy` and `chosenAt` | **Real.** The app shows "Chosen by Podbot" or "Chosen by you". |
| #8 `agentsMaySelectPronunciations` switch | **Real.** Defaults to true. A switch on the app's pronunciation screen sets it, and so does `save_show`. Run on the macOS host. |
| #8 bulk select | **Skipped.** `select_show_pronunciation` stays one entry per call. |

## Item 6: ad-break spacing

**Policy.** `Show.adPolicy = {maxSegmentMinutes, minSegmentMinutes, minTailMinutes}`.
- If it is absent, the defaults (12, 4, 3) apply. `list_shows` and `save_show` return it.
- `save_show {adPolicy}` merges any subset over the saved values. `null` restores the defaults. Omitting it keeps the saved value.
- An inconsistent policy is refused: min greater than max, or tail greater than max.
- Warnings always use the **live** show's policy, so a change shows up at once on episodes that already exist.

**Segments.** A segment is the program between ad-break points, from 0 to the end. Each break's point is the
middle of its gap, the same `at` that `adBreaks` reports. An episode with no `[AD BREAK]` gets no segments and no
warnings: shows without ads are not nagged.

**Warnings** (`warnings[]`, non-blocking) on `prepare_episode`, `get_episode` and `get_render`:

| kind | When | Suggestion |
| --- | --- | --- |
| `ad_segment_too_long` | segment > max | `add` a break at the line seam nearest to an equal split; the message says how many breaks the segment needs in all. |
| `ad_segment_too_short` | a non-final segment < min | `move` the break that ends it to the seam that splits its time with the next segment evenly. |
| `ad_tail_too_short` | the last segment < minTail | `move` the last break earlier: the even split, but no later than minTail before the end. |

Each warning has the following fields:

- `segment`, `start`, `end`, `minutes`
- `limitMinutes`
- `estimated`
- `suggestion {action, breakIndex?, at, afterLine?, minutes[]}`
- `message`

Example, from the test of the run report's case:

> The first segment runs 14:41 (0:00–14:41), over the show's 12-minute maximum. An [AD BREAK] after line 15 (≈7:30) would split it into 7:30 and 7:11.

**Estimates (prepare, and while generating).**
- Lines that already have audio use their real duration. The other lines use their words ÷ the speaker's words per minute.
- **Words per minute.** For each Fish cast member, the rate is taken from the newest 300 succeeded jobs whose args carry the member's `voiceId`: spoken words of the sent text (markup removed) over the returned duration.
- It needs at least 20 s of audio and is clamped to 80–260 wpm. Otherwise it is 150 × `speed`. OpenAI and xAI members use 150.
- The fake durations go through the app's own `episodeProject`, so the estimated layout uses the same rules as the real one.
- Music that is not resolved yet is left out, and `estimateNote` says so.
- The response adds `adSegmentsEstimated: true`, `speechRates [{speaker, wpm, source: history|default}]` and `estimatedDuration`.

**Exact.**
- `get_episode`, once `ready_for_review`, uses the generated layout. Its seams are line ends, so a suggestion names `afterLine`.
- `get_render` uses the rendered mix: its duration, its `adBreaks`, and seams at the ends of speech regions (else at the ends of unducked clips). It therefore reflects owner edits in a cloud version.
- W10's limit still applies: edits do not move markers.

## Item 7: names

### 7a. Prompting whisper.cpp: measured

**Fixtures.** Built with macOS `say` (voices Daniel and Samantha, 2 × 15 lines):

| Set | Lines | Content |
| --- | --- | --- |
| Correct names | 8 | 19 MTG terms (38 occurrences in all), spoken as Fish would receive them, respelled (Jace Bell-er-en, Oo-gin, …). |
| Wrong names | 4 | The script says one name, the audio says another ("Jace Balloon", "Eugene", "Frisco", "Jeffrey"). |
| Defects | 3 | A skipped sentence, a doubled phrase, tags read aloud. |

The model was `ggml-base.en` from `~/.cache` (the image uses the q5_1 quantization of the same model), and whisper.cpp was 1.9.5, the same version as the image.

**Finding 1: `-mc 0` disables the prompt.** whisper.cpp keeps at most `-mc` prompt tokens, so with `-mc 0` the
`--prompt` is silently ignored, even with `--carry-initial-prompt`. The output was byte-identical. A prompted pass
therefore uses `-mc 224 --carry-initial-prompt`.

A 91.5 s prompted file produced 30 segments in monotonic order and no loops; stdout reprints segments, so read the JSON. The
verdict pass keeps `-mc 0`.

**Finding 2: the results.** Names are counted over 38 occurrences, wrong names over 8 lines, and defects over 6 lines (correct kind found, and failed).

| Pass | Names exact | Names near | Names different | Wrong names spelled "right" | Defects caught |
| --- | --- | --- | --- | --- | --- |
| No prompt (W12, verdict pass) | 10 (26%) | 15 | 13 | **0 of 8** | 6 and 6 |
| Glossary of show terms | **31 (82%)** | 4 | 3 | **3 of 8** | 6 and 6 |
| Line text + glossary | 36 (95%) | 2 | 0 | **5 of 8** | 6 and 6 |

The prompt helps a lot with recognising names. It also writes the expected name over a wrong one:

- With the glossary, "Eugene" came out as "Ugin" for both voices.
- With the glossary, "Jace Balloon" came out as "Jace Beleren" for Daniel.
- With the glossary, "Jeffery" came out as "Teferi".

Prompting with the line text is worse still, so it is not used.

**Design.**
1. The **verdict pass stays unprompted**: WER, skipped, repeated, leaked tags. The glossary cannot hide anything there.
2. A line that names at least one show pronunciation term gets a **second pass prompted with the show's glossary**:
   - The prompt is `Glossary: <other terms>, <this line's terms>.`, at most 700 characters, and the line's own terms are always kept.
   - The second pass is used for names only.
3. Each occurrence gets a flag:

| Flag | When | Correct names (38) | Wrong names (8) |
| --- | --- | --- | --- |
| `heard` | spelled as written with **no** prompt | 10 | **0** |
| `listen` | close, or right only with the glossary's help | 25 | 4 |
| `mismatch` | another word (or nothing) even with the glossary | 3 | 4 |

The table counts the same 38 + 8 fixtures. No wrong name was ever flagged `heard`. Compared with the plain pass alone, false
"mismatch" alarms on correct names drop from 13 of 38 to 3 of 38. The cost is that 4 of the 8 wrong names move from
`mismatch` to `listen`. **`listen` is not "fine"**: the tool descriptions, the app and this report all say so.

A `mismatch` adds a `name_mismatch` **warn** finding. It also turns an `ok` verdict into `warn`, and its summary says
"N show names heard differently".

**Finding 3: word times.** Ground truth came from `say(before) + say(name) + say(after)`, with silence trimmed. "Covered" means the 0.3 s-padded clip contains the whole name; 12 names in each case.

| Times from | Covered | Worst start error | Worst end error |
| --- | --- | --- | --- |
| Token offsets, unprompted | 9 of 12 | 0.93 s | 0.41 s |
| Token offsets, prompted | **2 of 12** | 2.35 s | 1.62 s |
| DTW (`-dtw base.en -nfa`), unprompted | **12 of 12** | 0.32 s | 0.35 s |
| DTW, prompted | **12 of 12** | 0.21 s | 0.39 s |

So `WhisperCpp` now passes `-nfa -dtw <preset>`, with the preset taken from the model file name (`ggml-base.en-q5_1.bin` → `base.en`).
DTW does not work with flash attention, hence `-nfa`. `parseWhisperJson` uses `t_dtw`: a word starts at its first token
and ends where the next word starts.

**Cost.** I ran the image's own arm64 whisper-cli with the q5_1 model at `--cpus=2`, 2 threads, on 91.5 s of audio. The plain pass took 13.5–13.8 s, and the plain pass with DTW took 14.4–16.9 s, so DTW adds about 5–20%. The glossary pass adds one more full pass, for lines that name a show term only.

For a 68-line, 25-minute episode where half the lines name a term, my **estimate** is about 6–7 min of background CPU at 2 vCPU, against W12's 4 min. Speed on x86 is still unmeasured.

**Also fixed.** `compareLine` missed a doubled phrase when the aligner put the insertion in the middle of it. Measured
fixture D2, "made a pact. Made a pact.", was reported as `extra`. `repeated` now looks for two equal back-to-back windows
(1–6 words) that overlap the insertion and are not doubled in the script. On the fixtures, defects caught went from 4 of 6 to 6 of 6.

A multi-word term now matches word by word, and the worst word decides, so a right first name cannot hide a wrong surname.

### 7b. Name clips and the review list

**Stored checks.**
- A check result now stores:
  - the timed words;
  - `names`;
  - the prompt and the prompted transcript;
  - `version: 2`.
- Rows checked before this change (W12) are re-run when `check_episode_lines` or `list_name_occurrences` asks for them. The run-once rule still holds for current rows.
- No migration is needed: `line_checks.result` is JSON.

**`list_name_occurrences {episodeId, terms?, ttlSeconds?}`** has the read scope and is resource-scoped by episode, like `check_episode_lines`.
- It checks any unchecked lines that name a term and lists them in `pending`.
- For each occurrence it returns:
  - `term`, `entryId`, `rendering`;
  - `lineId`, `speaker`, `jobId`;
  - `expected`, `heard` (unprompted), `promptedHeard` and `flag`;
  - `start`/`end` in the take, and `clipStart`/`clipEnd` (±0.3 s, clamped to the take);
  - `episodeAt`, its place in the generated layout once every line has audio;
  - a signed `clipUrl` with `expiresAt`.
- `terms` filters the list. A word that is not a show term is located from the unprompted pass, so "Bell-er-in" can be found as written.

**Clip URL.** `GET /v1/name-clips/<job>?from=<ms>&to=<ms>&expires=&sig=` is public. The link is the capability: HMAC-SHA256 over the job, the range and the expiry, with a key in settings.
- It defaults to 1 h, with a maximum of 24 h.
- A widened range or an expired link gets 403. A range longer than 30 s is refused.
- The clip is cut from the retained 16-bit WAV in memory, and nothing is written.

**App.** Review › **Names to hear** comes from the owner route `GET /v1/episodes/:id/checks`, which now carries
`names` per line.
- There is one row per occurrence, grouped by term and in timeline order. The title is "Jace Beleren · heard "jace balloon"", and the subtitle gives the time, speaker and "Heard as another word", "Listen" or "Spelled as written".
- Tapping a row plays just that name (`playPassage` over the occurrence ±0.3 s) on the clip that plays its take, so Josh can tap through every "Bell-er-in" quickly. A mismatch row shows the alert icon.
- The footer says the recognizer cannot judge stress or sounds.
- The code is `serviceCheckView` (`studio/quality.ts`), the `ServiceChecks` shape (`nameSummary`, `nameRows`) and the `app.contract` section `service-names`.

### 7c. Phonemes: skipped, and why

- `espeak-ng` would phonemize a chosen respelling or IPA cheaply. It is a few MB, and it is on this Mac.
- A phoneme *recogniser* is the problem:
  - wav2vec2 phoneme CTC (`facebook/wav2vec2-lv-60-espeak-cv-ft`) is about 1.2 GB of weights plus a PyTorch or ONNX runtime.
  - Allosaurus is small, but it needs PyTorch, which is hundreds of MB.
  - Either would be many times the whole image's ASR budget of +62 MB.
- whisper.cpp writes words, not phones.
- So there is no automatic phoneme or stress check. **Stress and phoneme verification stays by ear**, helped by the clips.

## Item 8: agents choose show pronunciations

**`select_show_pronunciation`.** Access changed from `owner` to `generate`, with scope `{show}`; out-of-scope shows get `out_of_scope`.

The owner can still do anything. An agent may:
- choose or re-choose one of the entry's alternatives;
- create a new entry with a choice;
- append sourced alternatives.

An agent may not:
- change the term, locale, meaning or existing evidence (`forbidden`);
- clear a choice (`forbidden`);
- replace a choice the owner made (`owner_choice`, 409). This includes choices made before R3, since only the owner could choose then.

When the show's switch is off, every agent call is refused with `agent_choices_off`. The propose scope alone gets `forbidden`. A replay of the same `requestKey` returns the original result, and the fingerprint includes the connection.

**Attribution.**
- The service stores `chosenBy` (`{kind: "owner"}` or `{kind: "agent", connection, label}`) and `chosenAt` on the entry. It ignores whatever a client sends for these fields.
- Both are kept while the choice stands, for example through evidence saves and the app's audio attach, and replaced when the choice changes.
- `get_show_pronunciations` returns them.
- The app shows "Chosen by Podbot", or "Chosen by you" for the owner's and pre-R3 choices.

**Setting.** `Show.agentsMaySelectPronunciations` is absent by default, which means true.
- It can be set with `save_show` (omitting it keeps the value) or with the owner route `POST /v1/shows/:id/settings {agentsMaySelectPronunciations?, adPolicy?, expectedRevision?}`.
- The app's pronunciation screen has a switch, "Agents may choose pronunciations: On/Off" (`pronunciation-agents-choose`).
- The memory route `GET/POST /v1/shows/:id/pronunciations` now includes `agentsMaySelectPronunciations`.
- The owner overrides any agent choice from the same list, as before.

## API and schema changes

- **New tool:**
  - `list_name_occurrences` (read).
- **Changed tools:**
  - `select_show_pronunciation`: owner → generate, with a new description.
  - `check_episode_lines`: adds `names` and `lines[].names`, and the finding kind `name_mismatch`.
  - `save_show` and `list_shows`: add `adPolicy` and `agentsMaySelectPronunciations`.
  - `prepare_episode` and `get_episode`: add `adPolicy`, `adSegments`, `adSegmentsEstimated` and `warnings`, plus `speechRates`, `estimatedDuration` and `estimateNote` while estimated.
  - `get_render`: adds `adSegments` and `warnings`.
  - Pronunciation entries: optional, read-only `chosenBy` and `chosenAt`.
- **New routes:**
  - public `GET /v1/name-clips/:job`;
  - owner `POST /v1/shows/:id/settings`.
- **Snapshots** (`service/__snapshots__/mcp-registry.test.ts.snap`) were updated deliberately, with no removals. The changes are:
  - the new tool;
  - `select_show_pronunciation` "owner" → "generate", which also lists it in every scope combination that has generate;
  - the description and schema changes above;
  - the name-clip route.

  `resource-scope.test.ts` lists `list_name_occurrences` and `select_show_pronunciation`.
- **Compatibility.** The app parses pronunciation memory strictly. App builds from before this change will refuse a memory that carries `chosenBy` or `agentsMaySelectPronunciations`; W3's `status` field had the same effect. Ship the app with the service.

## Tests and gates

- **`tools/check.sh`:** ok, **560 pass**, 0 fail (baseline 551). New tests:

| Test file | Tests | What it covers |
| --- | --- | --- |
| `service/name-checks.test.ts` | 5 | `locateTerms`, flags, the glossary prompt, DTW parsing and presets, doubled phrases. End to end with a prompt-aware fixture recognizer: only named lines get a second pass, with the exact prompt; names, the finding and the summary; `list_name_occurrences` clips, padding and `episodeAt`; the WAV length of a fetched clip; widened and expired links get 403; a term filter including a non-term word; a stale W12 row is re-run. |
| `service/pronunciation-choice.test.ts` | 1 | The propose scope is refused; an agent chooses; replay; term edits and clearing are refused; another agent re-chooses; the app view label; the owner overrides through the app route; `owner_choice`; evidence saves keep the attribution; the setting through the owner route is kept by `save_show`; `agent_choices_off`; the owner still chooses. |
| `service/ad-segments.test.ts` | 2 | Pure: 14:41 with its suggestion and message, a short tail, a short middle segment, "needs 2 breaks", no breaks, merge validation. Service: policy save and refusal; estimates at 150 wpm; generation with tones; exact segments and a tail warning with `afterLine`; a later episode estimated from history (216 wpm); `get_render` with the same segments and a suggestion at the end of speech. |
| `studio/tests/service-checks.test.ts` | +1 | Name rows: padding, clamping, grouping, severity and the summary. |

- **Biome:** run on changed files only. An `import type` rewrite in two files was reverted.
- **macOS host, under `/tmp/audio-studio-mac.lock`:** `bun tools/native_names_fixture.ts macos` (new) passed, 1 of 1. It covers:
  - Review shows **Names to hear** with both rows and the summary, and a tap selects and plays the Ugin occurrence (range 2.2–3.3 s).
  - The pronunciation screen says "Chosen by Podbot" for the agent's choice and nothing for the unchosen term.
  - The switch turns agent choices off, after which the service refuses Podbot with `agent_choices_off`.

  The fixture Fish was called once (a stub, not Fish) and there were 0 paid provider calls. No URL-opening control was tapped. iOS was not run.
- **Docker:** the Dockerfile was not touched. The image's arm64 `whisper-cli` and q5_1 model were run locally with `-nfa -dtw base.en` and a prompt (timings above). Nothing was built or pushed.

## Notes for the lead

- There is no migration. The new state lives in JSON: the show row, pronunciation entries and `line_checks.result`.
- **Files:**
  - Service: `ad-segments.ts`, `name-clips.ts` (new); `line-checks.ts`, `line-compare.ts`, `production.ts`, `renders.ts`, `show-resources.ts`, `creative-api.ts`, `server.ts`, `mcp/tools.ts`, `http/owner-routes.ts`.
  - Studio: `creative-resources.ts`, `pronunciation.ts`, `sources-pronunciation.ts`, `quality.ts`, `sources-quality.ts`, `shapes.contract`, `members-pronunciation.contract`, `app.contract`.
  - Tools: `tools/native_names_fixture.ts` (new).
  - `README.md`: one paragraph.
- `production.episode()` now builds an estimated layout while estimating. Before generation it also queries the jobs table per cast member, at most 300 rows each, for episodes that have ad breaks.
- The measurement scripts were throwaway and are not in the repo. Their method and fixtures are described above.
