# R4d: QA and responsiveness (gaps 11, 12, 5 and "owner-only pronunciation picks")

Clone `as-r4d`. No Fish, OpenAI or xAI calls, and no live service. Tests use fixture Fish, fixture
recognizers and mocked slow processes. The benchmarks ran the image's own arm64 `whisper-cli` 1.9.5 and its
`ggml-base.en-q5_1.bin` (`audio-studio:r3d-local`, Docker on Apple Silicon, `--cpus=4`). **All speed numbers are
arm64, not the x86 server.** The fixtures are 16 macOS `say` (Daniel) lines in the Jace 3 style plus 8 two-line
joins: 24 files, 258 s of audio, 72 name occurrences.

| # | Item | Status |
| --- | --- | --- |
| 1 | Gap 11: `get_episode` hangs while generating | **Fixed.** Reads wait at most 1.5 s for loudness; ffmpeg measurements are bounded service-wide. |
| 2 | Gap 12: slow and inaccurate speech check | **Shipped:** 2.15× throughput, confirmed repeats/skips, sound-alike merged/split names, respelled scripts. **Deferred:** a larger model. |
| 3 | Gap 5: ad suggestions ignore seams | **Fixed.** Suggestions prefer a nearby chapter, music change, `[GAP]` or long `[PAUSE]` and report `seam`. |
| 4 | "Owner-only pronunciation picks" | **No functional gap.** The tool texts and error messages told agents they could not choose; they are fixed. The exact calls are below. |

No migration. No Dockerfile change.

## 1. Gap 11: reads hang during generation

**Cause.** Both reads awaited loudness measurement before answering: the owner `GET /v1/episodes/:id` and the MCP
`get_episode`.

`Production.measureLoudness` worked like this:
- It awaited, one after another, every generated line whose `job:<id>` loudness was not stored yet.
- It then awaited every cued music track without stored loudness.
- Each measurement is a full ffmpeg `ebur128=peak=true` pass (4× oversampled true peak), with a 120 s timeout.

During generation, two more things compete for the same 4 cores:
- The worker starts one measurement per finished line, with no limit.
- Line checks run whisper with 2 threads, plus a second, glossary-prompted pass.

A read therefore queued behind every in-flight or missing measurement. Under load that wait can reach minutes, and
a measurement that times out costs the full 120 s.

The other suspects were ruled out:
- **SQLite locks:** the service has one in-process connection and no other writer, so `busy_timeout` never waits.
- **Sync work:** building `agentEpisode` for a 74-line episode with an ad break takes about 3 ms per call (measured).
- **Whisper:** it runs as an async child process and is never awaited on a read.

**Fix.**
- `measureSlots` (`service/loudness.ts`) caps loudness measurements at 2 at a time, service-wide. Lines, music and
  verified audio share it; the rest wait in order, and a measurement's timeout starts when it gets a slot.
- `measureLoudness(id, {waitMs})` now does two things:
  - it starts every missing measurement at once, within the slot cap, and skips keys that are already stored;
  - it waits at most `waitMs`. Both reads pass `READ_MEASURE_WAIT_MS = 1500`.
- Measurements that are still running finish in the background, and a later read picks them up.
- `get_episode` adds `loudnessPending`: the number of lines and tracks still measuring. `speechLoudness` and auto
  `musicLevels` settle once it reaches 0.
- The owner route's JSON is unchanged, so older app builds are unaffected.
- Sync prepare and renders still wait for the full measurement, because their output depends on the levels.
- whisper.cpp now runs under `nice -n 10` (when `nice` exists), so recognition yields the CPU to reads and the Fish worker.

**Test** (`service/read-responsiveness.test.ts`). Every loudness measurement and every line check hangs until the
test releases it.

| Read | Before | After |
| --- | --- | --- |
| `get_episode` while generating (3 of 6 lines done) | Hung; cut off at 10 s | 1.52 s, `loudnessPending: 3` |
| `get_episode` when ready, nothing measured | Hung | 1.51 s, `loudnessPending: 6`, `speechLoudness: null` |
| Owner `GET /v1/episodes/:id` | Hung | 1.52 s |

The test also checks:
- only 2 measurements run at once;
- `check_episode_lines` answers in under 1 s while checks hang;
- after the measurements are released, `loudnessPending` is 0 and `speechLoudness` is set.

## 2. Gap 12: the speech check

### Speed

These are raw `whisper-cli` runs over the 24 files. Every run uses `-mc 0 -nfa -dtw base.en`.

| Lines at once × threads | Decoding | Wall (s) | Speed-up |
| --- | --- | --- | --- |
| 1 × 2 (production today) | beam 5 (default) | 63.3 | 1.0× |
| 1 × 4 | beam 5 | 36.3 | 1.74× |
| **2 × 2 (shipped)** | **beam 5** | **32.5** | **1.95×** |
| 4 × 1 | beam 5 | 33.1 | 1.91× |
| 2 × 2 | greedy (`-bs 1`) | 25.8 | 2.45× |
| 2 × 2, no DTW, flash attention on | beam 5 | 30.2 | 2.10× |

Greedy decoding is faster, but on these fixtures it was less accurate:

| Decoding | WER | Names spelled exactly (of 72) |
| --- | --- | --- |
| Beam 5 | 4.3% | 27 |
| Greedy | 4.8% | 25 |

So the verdict pass stays on beam search. DTW stays on, because the name clips need it.

**Shipped:**
- `ASR_PARALLEL` (default 2) lines are checked at once, each with `ASR_THREADS` threads (default 2): 4 threads on
  the 4-core server.
- The glossary pass is skipped when the plain pass already spelled every name exactly. Such a name is flagged
  `heard` whatever the glossary pass says, so the flags cannot change.

**End to end.** `LineChecks.run` was emulated with each tree's own code on the same 24 files in the image.

| | Before (1 × 2) | After (2 × 2) |
| --- | --- | --- |
| Wall time | 127.1 s | 59.2 s |
| Lines per minute | 11.3 | 24.3 (**2.15×**) |
| Recognizer passes | 48 | 44 |
| Verdicts (ok / warn / fail) | 15 / 9 / 0 | 17 / 7 / 0 |
| Names (heard / listen / mismatch) | 26 / 36 / 6 | 27 / 36 / 5 |

**x86 estimate (unmeasured).** Pod Bot saw about 4 lines per minute (18 min for 74 lines). The same 2.15× would make
that about 8–9 lines per minute, or about 9 min.

VAD was not added. It needs a second model (silero) in the image, and Fish lines have little silence to skip.

### False repeats and skips

A failing `repeated` or `skipped` finding now needs a second pass to confirm it:
- The second pass runs only on lines that have such a finding. It is unprompted and decodes greedily (`-bs 1`,
  `variant: "confirm"`).
- If the second pass reports the same kind within 3 words, the finding stays a fail (`confirmed: true`).
- Otherwise it is downgraded to a warn (`confirmed: false`), and the summary says
  "repeated heard by one pass only (listen)".
- The verdict's WER is the lower of the two passes. The reported `wer` stays the verdict pass's.
- The stored check keeps `confirmHeard`.

This targets the "you're" / "the the" cases. A real stutter that both decoders hear still fails. Leaked tags and
WER-only fails are unchanged.

### Names

**Merges and splits.** `soundKey` (`service/line-compare.ts`) is a rough English consonant key: soft c/g, ph, sh,
th and a final "nd"→"n", with letters read as their names ("l s" → "els"). It matches only where the recognizer
merged or split words:

| Script | Heard | Before | After |
| --- | --- | --- | --- |
| "Jace and" | "Jason" | `missing` warn | one near `name` match |
| "Elesh" (merged with "Norn") | "elishnorn" | mismatch | `listen` (the merged neighbour is compared too) |
| "Elesh Norn" | "L. S. Norn" | — | near |

Pod Bot's "Jace and" → "Jason" warns reproduce on the fixtures ("Jason Vrasker", "Jason Power"), and they are now
`ok`. Over the beam outputs, the compare step went from WER 4.3% with 5 warns to WER 3.4% with 2 warns.

Two guards keep this narrow:
- A join needs both merged words to add a sound, so "accident they" never stands for "accident".
- A single word against a single word stays judged by spelling, so "Ojin" or "Eugene" for "Ugin" is still `different`.

**Garruk → "garret" is unchanged** and stays `listen`: "garret" is a close spelling, but it does not sound alike.

**Respelled scripts.** Pod Bot's scripts carry respellings ("Bell-er-in"), so before this change none of those names
matched a show term and none got a name check. Now:
- An entry's `respelling` alternatives count as the term (`aliases`) in both `check_episode_lines` and
  `list_name_occurrences`.
- What was heard is compared with both the respelling and the written term.

`LINE_CHECK_VERSION` is now 3. Version-2 rows stay valid and are not re-run.

### Larger model: decided against for now

- `small.en` is not cached on this Mac, so it could neither be benchmarked nor checksum-verified without
  downloading it.
- It is several times slower per pass than `base.en`, which works against the speed complaint.
- The confirmation pass handles most of the false fails that Pod Bot dismissed with small.en and medium.en.

A later option is to use `small.en` for the confirmation pass only. It would download lazily into `/data`, pinned
and sha256-checked, and would run only on flagged lines.

### Tests

**`service/speech-checks-r4.test.ts`** (4 tests):
- sound keys and merges, with the guards;
- `confirmFindings`;
- merged, spelled-out and respelled terms;
- end to end:
  - 2 lines run at once;
  - unconfirmed repeat → warn;
  - confirmed "the the" → fail;
  - no glossary pass for exact names;
  - a respelled term gets a name check and an occurrence clip.

**Updated:**
- `name-checks.test.ts`: the call order now interleaves across parallel lines.
- `foundation.test.ts`: the `parallel` env default.

## 3. Gap 5: ad-break suggestions use natural seams

**Seams.** `naturalSeams(cues)` (`service/ad-segments.ts`) marks each line end, strongest kind first:

| Kind | From |
| --- | --- |
| `chapter` | `[CHAPTER]` |
| `music change` | a bed start or stop, sting, intro or outro |
| `music-up` | `[GAP]` |
| `scene break` | `[PAUSE]` of 1.5 s or more |

**Choosing a seam.**
- A suggestion takes the best natural seam within a quarter of the part's length of the balanced point, between 1
  and 3 minutes away.
- Each rank costs 20 s, so a chapter 26 s away beats a music change 5 s away.
- The seam must leave both parts within `adPolicy`.
- Otherwise the suggestion falls back to the balanced line end.

**Output.**
- `suggestion` gains `seam` (`chapter`, `music change`, `music-up`, `scene break` or `none`) and `seamLabel` (the
  chapter title or track).
- The message says it, for example "An [AD BREAK] after line 55 (≈m:ss), where the chapter “Unafraid” starts, would split…".
- `get_render` marks the end of speech before each chapter as a `chapter` seam. This path has no test of its own.

**Test** (`ad-segments.test.ts`, +1):
- **Pure:** the line-18 song change beats the "Home" chapter. The balanced line 54 moves to the "Unafraid" chapter
  after line 55. A policy that would leave a short segment falls back to `none`.
- **Through `prepare_episode`:** a 74-line Jace 3-shaped script with the mid-roll after line 34 gives:
  - after line 18, `seam: "music-up"` (`[GAP 16]`);
  - after line 55, `seam: "chapter"`, `seamLabel: "Unafraid"`, not line 54.

## 4. "Owner-only pronunciation picks"

**Findings.** Nothing blocks Pod Bot:
- `select_show_pronunciation` has had the `generate` access since R3, so it is listed for Pod Bot's credential.
- `agentsMaySelectPronunciations` is absent by default, which means on.
- A pick does reach generation. The new test `pronunciation-agent-pick.test.ts` covers it: Pod Bot picks, the next
  `prepare_episode` lists the term in `appliedPronunciations`, and `sentText` carries the respelling.

**Why it looked owner-only.** The texts Pod Bot reads said it was:
- `save_pronunciation_evidence`: "Agents cannot select a rendering".
- Evidence saves that set `chosen` failed with "the owner selects…" or "The owner must choose the pronunciation…".
- `get_show_pronunciations`: "the owner’s chosen rendering".

Its run made 0 picks and baked the respellings into the script. A respelled script matches no term, so even a pick
would not apply.

**Fixed.**
- Those descriptions and errors now name `select_show_pronunciation`.
- They say that picks apply only to episodes prepared later, from scripts with plain spellings.

**What Pod Bot should call:**
1. `get_show_pronunciations {showId}`. Note `revision` and each entry.
2. For each term, `select_show_pronunciation {showId, expectedRevision, requestKey, entry}`:
   - `entry` is the entry as read, with `chosen` set to an alternative's id.
   - Use the returned `revision` as the next call's `expectedRevision`. There is one entry per call; there is no
     bulk select.
   - It is refused with `owner_choice` when Josh already chose, and with `agent_choices_off` when Josh turned
     agent choices off.
3. Write the script with plain names ("Jace Beleren", not "Jace Bell-er-in").
4. `prepare_episode` after the picks, then check `appliedPronunciations` and `lines[].sentText`.
   - A draft prepared earlier keeps its snapshot, so prepare it again.
   - Lines whose sent text comes out identical to an earlier take reuse it for 0 credits.

**Deferred:** bulk select (R3 deferred it too).

## Files

**Service:**
- `loudness.ts`, `production.ts`, `http/owner-routes.ts`, `mcp/tools.ts`
- `line-checks.ts`, `line-compare.ts`, `name-clips.ts`
- `env.ts`, `server.ts`
- `ad-segments.ts`, `renders.ts`
- `creative-api.ts`, `show-resources.ts`

**Tests:**
- New: `read-responsiveness.test.ts`, `speech-checks-r4.test.ts`, `pronunciation-agent-pick.test.ts`.
- Updated: `ad-segments.test.ts`, `name-checks.test.ts`, `foundation.test.ts`.

**Other:**
- Snapshot: `__snapshots__/mcp-registry.test.ts.snap`. The changes are:
  - `get_episode`: `loudnessPending`, and the suggestion's `seam`;
  - `check_episode_lines`: description, and `confirmed`;
  - `get_show_pronunciations` and `save_pronunciation_evidence`: descriptions.
- `README.md`: `ASR_PARALLEL`.

**Gate:** `tools/check.sh` ok, **616 pass**, 0 fail (baseline 609).
