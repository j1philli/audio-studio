# W12: QA (run-report item 11) and render-time `<slow>` (item 12)

This covers the round-2 gap-list rows "Whisper QA per chunk", "Name stress / phoneme / DTW checks",
"Gap fixes … and the dup audit", "Loudness −16 LUFS / −1.6 dBTP, MP3 compensation and re-measure"
and "Script → TTS markup". Fish was never called. Every test uses fixture recognizers or fixture Fish
clients.

## What is real and what is framework only

| Piece | State |
| --- | --- |
| Local ASR line check (whisper.cpp `base.en-q5_1`) | **Real, and wired into the image.** Built and run in the local Docker image (arm64). An end-to-end run inside the image flagged all three defect fixtures and passed the clean one. |
| Pluggable recognizer + fixture recognizer | Real. Tests use `FixtureRecognizer`; production uses `WhisperCpp` from `ASR_WHISPER_*`. |
| Name checks | **Partial.** The compare step lists recognizer spellings that are close to the written word (`name`, info). There is no stress, phoneme or DTW check. |
| True-peak mastering | Real. ffmpeg two-pass loudnorm, a 4× oversampled limiter when needed, and an MP3 re-measure with compensation. |
| Duplicate / click / clipping / silence audit | Real (TypeScript, on the rendered WAV). |
| Review display | Real data path (owner route, `serviceChecks` source and Review section) and unit-tested. **The native app was not launched**, so the section has not been seen on a device or on the Mac. |
| Render wrapper `<slow>` | Real. Tested with fixture Fish that records `text_to_speech` arguments, dry runs included. |
| Linux amd64 | The image build (AVX2 flags) completes under Rosetta emulation. Speed on real x86 was **not measured**. |

## 11.1 Free local ASR check per line

### Recognizer choice

I evaluated whisper.cpp v1.9.5 (`whisper-cli`) with the English-only quantized models. faster-whisper
was rejected: it needs pip wheels for CTranslate2, tokenizers, PyAV and onnxruntime, roughly 150 MB+
of Python deps on top of the model. whisper.cpp builds from a pinned tarball into one 2.3 MB static
binary with no runtime deps beyond libstdc++.

Test audio: four lines narrated with the macOS `say` voice Daniel (not Fish), written in the run
report's style.
- `clean`: 11.4 s.
- `skipped`: the middle sentence is dropped.
- `repeated`: says "bound there, bound there".
- `leaked`: says "Slow. … Pause. …".
- A separate 115 s narration was used for throughput.

| Model | Size | 11.4 s line, 2 CPU | 115 s, 2 CPU | Defects flagged | Notes |
| --- | --- | --- | --- | --- | --- |
| `base.en-q5_1` (**chosen**) | 59.7 MB | 2.3 s | 12.6 s (RTF 0.11) | 3/3, clean = ok | Better spelling of names (Eldrazi, Ravnica, Azorius) |
| `tiny.en-q5_1` | 32.2 MB | ~1.2 s | 4.9 s | 3/3, clean = ok | More name damage ("Jase Belerin") |

Measured in the image built on Apple Silicon under OrbStack, linux/arm64, `--cpus=2`, 2 threads:
- **Peak memory:** 196 MB RSS per line.
- **In-service per-line time:** 2.0–3.1 s for 6–11 s lines. This includes the ffmpeg 16 kHz conversion and model load, about 1 s of fixed cost per line.
- **4 CPUs:** about 2× faster (1.6 s per line, 115 s audio in 7.9 s).
- **Full end-to-end in the image:** service, fixture Fish, the worker downloading the four fixtures, auto checks with `checkLines` on, then the tool. 8.6 s at 2 CPUs.
- **68-line, 25-minute episode (estimate):** about 4 min of background CPU at 2 vCPU on arm64. A typical x86 VPS with AVX2 will likely be 1.5–3× slower, but that is unmeasured. Under Rosetta emulation the amd64 binary ran the 11.4 s line in 7.4 s, which is not representative.

Known recognizer behaviour:
- **Long-form drift.** On the 115 s file, whisper dropped or doubled a sentence across its 30 s windows even with `-mc 0`. One line is one paragraph (the run report's longest was 982 bytes, about 60 s), so a line spans at most two windows. Still, read `repeated` or `skipped` on very long lines as "listen", not "proven".
- **No prompt.** The recognizer runs without the script as a prompt. A prompt would bias it toward the expected words and hide mistakes.

### Image and deploy wiring

`Dockerfile` has a new `asr` build stage, `FROM` the same pinned bun image.
- **whisper.cpp:** downloaded from `github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.5.tar.gz`, sha256 `ff1a9053…dc1720`.
- **Build:** static, `GGML_NATIVE=OFF`; AVX/AVX2/FMA/F16C on amd64, NEON baseline on arm64.
- **Model:** `huggingface.co/ggerganov/whisper.cpp/resolve/5359861c…/ggml-base.en-q5_1.bin` (pinned commit), sha256 `4baf70dd…fdd2f`, checked with `sha256sum -c`.
- **Final image:** `COPY --from=asr /out/ /opt/asr/` and sets `ASR_WHISPER_BIN` and `ASR_WHISPER_MODEL`. Nothing is downloaded at run time.
- **Cost:** about +62 MB in the image. The stage took 54 s locally, mostly compile.

`tools/coolify_bundle.py` now keeps `COPY --from=` lines, which it used to replace along with every
other `COPY`. It refuses to emit a bootstrap that lost the ASR stage. The model is not in the source
archive: source is 118 KB, against the 2 MiB bound, and the bootstrap Dockerfile is 30 KB of the
120 KB bound. The Coolify server compiles the stage once per deploy; it is layer-cached after that.

`tools/bootstrap.sh`: `AUDIO_STUDIO_ASR=1` downloads the same pinned, hash-checked model into
`.tools/asr/` for local dev, to be used with `brew install whisper-cpp`. The env vars are
`ASR_WHISPER_BIN`, `ASR_WHISPER_MODEL` and `ASR_THREADS` (default 2), and the README mentions them.

### Check framework (`service/line-checks.ts`, `service/line-compare.ts`)

**Recognizer and queue**
- **Recognizer interface:** `{name, available(), transcribe(path, {timeoutMs, work})} → {text, words[{word,start,end}]}`.
- **`WhisperCpp`:** converts the line to 16 kHz mono with ffmpeg, then runs `whisper-cli -l en -mc 0 -ojf`. Tokens become timed words.
- **Queue:** in-process and serial. Rows are keyed by (episode, line, take job) in the new `line_checks` table (**migration v6**, together with `audio_audits`).
- **Run-once rule:** a take is checked once. A failed check is retried on the next request.
- **Bounds:**
  - 5 min wall clock per line;
  - ≤ 600 s of audio per line;
  - ≤ 5000 waiting checks across the service (`quota_exceeded` beyond that).

**Opt-in background check**
- `save_show {checkLines: true}`.
- `Worker.onSucceeded` fires after a Fish job is retained and settled. When the recognizer is installed and the live show opted in, the line is queued. This covers original lines and retakes.

**Comparison** (clean take text vs the heard words; the sent text supplies the tag vocabulary)
- **Words:** markup is removed, hyphenated respellings are joined, number words match digits, and alignment is a word-level Levenshtein.
- **Near matches:** a recognizer spelling within 0.6 character similarity (≥ 4 letters) is a `name` finding (info). It is not counted in WER.
- **Compounds:** a split or joined compound ("planas walkers" for "planeswalkers") is one near match.
- **Findings:**
  - `skipped`: ≥ 3 deleted words, fail.
  - `missing`: 1–2 deleted words, warn.
  - `repeated`: inserted words equal the words beside them, fail.
  - `leaked_tag`: an inserted word from the sent text's `[…]`/`<…>` words or slow, pause, long, break, whisper, soft, …; fail. A near-miss such as "cause (pause?)" is warn. A tag word the script itself says is ignored.
  - `extra`: other inserted words, warn when ≥ 3.
  - `substituted`: info, or warn when ≥ 3.
- **Verdict:**
  - fail if any finding is fail, or WER > 25%;
  - warn if any finding is warn, or WER > 10%;
  - otherwise ok.

**Tool `check_episode_lines {episodeId, lineIds?}`.** Access **read**, resource-scoped by episode.

Returns `{episodeId, recognizer{name, available}, checked, pending, flagged, lines[{lineId, speaker, jobId, status: not_generated|unavailable|queued|running|checked|failed, verdict, wer, summary, heard, findings[{kind, severity, expected, heard, at, word}], recognizer, checkedAt, error}], next}`. Poll it with the same call.

Why read scope and not generate:
- It calls no provider and spends no credits or dollars.
- It never changes an episode, take or cast.
- Its results are derived data, idempotent per take.
- CPU is bounded by the serial queue, run-once per take and the waiting cap.

This is the same reasoning that made `render_episode_mix` a read tool. A credential that can read an
episode can already download every line.

**Review.** The owner route `GET /v1/episodes/:id/checks` returns `{lines: <the view above>, audit: <latest checked audit>}`. In the app:
- a `serviceChecks(source, endpoint)` source in `studio/sources-quality.ts`;
- a pure `serviceCheckView` in `studio/quality.ts`;
- a "Service checks" section in Review (`app.contract`).

The section lists flagged lines (fail first), each on the clip that plays its take at the first timed
finding, then audit findings by severity. A row opens the passage (`editPassage`).

## 11.2 True peak in mastering

`render_episode_mix.normalize` now accepts `true` (−16 LUFS / −1.5 dBTP) or `{lufs?: −30…−10, truePeak?: −9…0}`.
`ENCODER_VERSION` is bumped to 2, so earlier normalized renders are not served from cache.

The pipeline:
1. A `loudnorm` measure pass.
2. A linear `loudnorm` apply pass to float WAV (ffmpeg drops to dynamic mode itself when linear gain would break the ceiling).
3. An `ebur128=peak=true` measure.
4. Only if the true peak is still above the ceiling: `aresample 4× → alimiter (ceiling −0.3 dB) → aresample`, then measure again.
5. Encode.
6. Decode and measure the **delivered file**. For an MP3 that exceeds the ceiling, lower the level by the excess + 0.1 dB and re-encode, at most twice.

`get_render.loudness` returns:
- `{target, truePeakTarget, input{integrated, truePeak, lra}, output{integrated, truePeak, lra}, limiter, mp3Compensation, applied}`;
- `measured` and `truePeak`, which stay as the input values for older clients.

Test results:
- **Default target, `true`:** a quiet tone with bursts comes out at −16.4 LUFS and −1.8 dBTP as MP3. The ffmpeg re-measure matches the reported values within 0.15.
- **Limiter path:** `{lufs: −10, truePeak: −0.5}` gives `limiter: true` and output ≤ −0.5 dBTP.
- **MP3 compensation path:** 16.5 kHz bursts at 128 kbps give `mp3Compensation 1.9 dB`, and the delivered MP3 is ≤ −0.5 dBTP.
- **Loudness under a ceiling:** when the ceiling forbids the loudness target, the output is quieter than the target, never louder. It is reported, not hidden.

## 11.3 Duplicate and crackle audit

**Tool `audit_episode_audio {episodeId? | versionId?}`.** Access read, resource-scoped like `render_episode_mix`, no credits.
- It requests (or reuses) the plain 44.1 kHz WAV render of the same source, so it is metered like a render for agents.
- It then audits once per render key and stores the result in `audio_audits`.
- Returns `{status: rendering|queued|running|checked|failed, renderId, episodeId, versionId, duration, counts, findings[{kind, severity, start, end, repeatAt?, count?, label}], truncated, error, next}`. Call it again until the status is `checked`.

What `AudioAuditor` (streaming and pure) detects:
- **Duplicates.**
  - **Features:** 20 ms hop, 1024-point FFT, 16 log bands from 150 Hz to 7 kHz. Each frame's mean-removed shape vector is normalized.
  - **Match:** for lags of 0.5–8 s, a duplicate is a run of ≥ 25 frames (0.5 s) where both frames are inside the plan's speech regions and above −55 dBFS, cosine ≥ 0.92 and level within 3 dB.
  - **Severity:** high when back to back (gap ≤ 1 s), else medium.
  - **Results:** on real (`say`) speech, a 0.6 s inserted copy was found, with zero false positives on clean speech or across 115 s. A TTS re-synthesized stutter ("bound there, bound there") is not a sample copy and is left to the ASR check.
- **Clicks and crackle.** A second-difference spike ≥ 3000 and ≥ 12× the mean of the 2 ms either side (±2 samples excluded), which is also a local max. Spikes 5 ms apart merge. Five or more within a second are crackle. Clicks at the edge of a clipped run are reported as clipping.
- **Hard clipping:** runs of ≥ 2 full-scale frames, merged within 50 ms.
- **Digital silence** (≤ 1 LSB, ≥ 20 ms):
  - inside a clip: `dropout` (high when ≥ 100 ms);
  - a gap of ≥ 3 s: `silence_gap`;
  - head or tail of ≥ 1.5 s: `edge_silence`.
  - Normal line pauses are not reported.
- **Caps and speed:** at most 200 findings (severity first, `truncated` beyond that). Analysis is about 1.9 s per 10 minutes of audio on an M-series Mac (about 11 s per hour), streamed in 256 KB blocks.

## 12 Render-time `<slow>`

**Rule:** `save_show {renderWrapper: {wrap: "slow", exemptTerms?: [...], directionOutside?: true}}`. Omitting it on a later save keeps the rule; `null` removes it.
- Stored on the show and pinned in the episode's show snapshot at prepare, like the cast and model.
- `list_shows` and `save_show` return it.

**`wrapForSpeech` in `studio/script.ts`** (pure):
- A leading `[direction]` stays outside when `directionOutside`.
- The plain text is split into sentences. Consecutive sentences share one `<slow>…</slow>`.
- A sentence naming an exempt term stays unwrapped. Terms match case-insensitively on whole words, in the written form or the respelled form under the captured pronunciations.
- Explicit tag spans (`<slow>`, `<soft>`, …) are kept verbatim and never nested. The wrapper closes before them and reopens after; this is the run-report line-10 refusal shape.
- `[directions]` at a run's edge move outside the wrapper.
- Respellings are applied after wrapping.

**Where the wrapped text is used**
- **Generation:** `speechArguments(text, member, schema, pronunciations, wrapper)` sends `speechText()` (wrap, then respell) for episode lines and retakes. A retake's `[direction]` is still prepended outside.
- **Estimates:** the offline estimate (`planScript` and the episode list) prices the wrapped bytes. Dry-run quotes and reservations use the job args, which are already wrapped.
- **Previews:** `prepare_episode` and `get_episode` lines carry `sentText`, the job's actual text once queued, else a preview. The stored script, the line text, takes and the editor project stay clean.

The test uses fixture Fish that records every `text_to_speech` call. The dry run and the real call
both carry the exact wrapped text for both lines and the retake, and `reserved` equals the sum of the
wrapped-byte estimates.

## Tool shapes added or changed

- **New, read:**
  - `check_episode_lines {episodeId, lineIds?}`
  - `audit_episode_audio {episodeId?|versionId?}`
- **Changed:**
  - `save_show`: `+renderWrapper`, `+checkLines`.
  - `render_episode_mix.normalize`: `boolean | {lufs?, truePeak?}`.
  - `get_render`: `+loudness` (documented).
  - `get_episode` lines: `+sentText`.
  - `list_shows` items: `+renderWrapper`, `+checkLines`.
- **New owner route:** `GET /v1/episodes/:id/checks`.
- **Snapshots:** the MCP and route snapshots (`service/__snapshots__/mcp-registry.test.ts.snap`) were updated deliberately: two tools, the schema and description changes above, and one route. Both tools are in `resource-scope.test.ts`.

## Gates

- **`tools/check.sh`:** passes with **527 tests**, up from the 513 baseline. New tests:
  - `line-checks.test.ts`: 6;
  - `audio-audit.test.ts`: 3;
  - `render-wrapper.test.ts`: 2;
  - `renders.test.ts`: +1 true-peak;
  - `studio/tests/service-checks.test.ts`: 2.
  - Updated: migrations (v6), env defaults, resource scope, snapshots.
- **Biome** was run only on changed files.
- **Docker:** built locally only (`audio-studio:w12-local` and `audio-studio-asr:w12-amd64`); nothing was pushed. `python3 tools/coolify_bundle.py` gives source 118,520 bytes and a 30,208-byte bootstrap.
- **No macOS or iOS run.** The Review section was checked through the contract build, typecheck and the pure view tests only.

## Notes for the lead

- **Migration conflict risk:** migration **v6** (`qaTables`) will conflict with any other workstream that also adds v6. Renumber on merge; the tables are self-contained.
- **Opt-in source:** the background check reads `checkLines` from the **live** show, so toggling it applies to episodes already generating. The render wrapper reads the episode's **pinned** snapshot.
