# R3-9: render assets (stems, labels, captions, clips, video)

The external agent built stems, Audacity labels, captions, clips and YouTube videos outside the studio
with its own scripts. They are now options of the service render. Each output is an **artifact** of the
same render, so the whole family keeps the W5 rules:

- It is cached by content identity.
- It is bound by the render quotas.
- It runs only ffmpeg on audio the service already holds. It never calls a provider and never spends
  credits. Every test uses a Fish stub that fails if called.

The work is service-only. There is no app "Exports" list (see "Not done").

## Shape

`render_episode_mix` (and `POST /v1/renders`) takes these new options. Leaving them all out keeps the W5
render, including its cache key.

| Option | Output artifacts |
| --- | --- |
| `stems: true \| {by: "role"\|"speaker"}` | `stem-voice.wav`, `stem-music.wav`, `stem-effects.wav`, or `stem-voice-<speaker>.wav` per speaker |
| `labels: true \| {reviewNotes: true}` | `labels.txt` (Audacity label track) and `markers.json` |
| `captions: true` | `captions.srt` and `captions.vtt` |
| `clips: [{start, end, title?, fadeMs? = 50, format?}]` | `clip-<n>[-<title>].mp3\|wav` |
| `video: {format: "mp4", resolution, artwork?, waveform?, captions?: "burned"\|"none", of?, background?}` | `video.mp4` (the episode) and/or `clip-<n>….mp4` |

**`get_render`** adds `artifacts`. This list holds every file of a succeeded render, the mix first. Each
entry has:

- `name`, `kind` (`mix`, `stem`, `labels`, `markers`, `captions`, `clip`, `video` or `clip-video`),
  `mimeType`, `filename` and `bytes`;
- its own HMAC-signed `downloadUrl` and `expiresAt`, and a bearer `fileURL`;
- where it applies: `lane`, `start`, `end`, `title`, `duration` and `resolution`.

`get_render` also adds `assets`, a summary of what was asked for: lane names, cue count, caption timing
counts, clips and the video look.

**Routes.** There are four new routes. Both check scope by render, like the W5 file routes.

- `GET`/`HEAD /v1/renders/:id/artifacts/:name/download?expires=&sig=` is public. The link itself is the
  capability.
- `GET`/`HEAD /v1/renders/:id/artifacts/:name` is the bearer route.

An artifact's signature covers `render:<id>:<name>:<expires>`, so a link for one file cannot open
another. The mix's signature is unchanged, so old links still verify. Range requests are supported.

**Tool choice.** I extended `render_episode_mix` and did not add `render_episode_assets`. One tool keeps
one source resolution, one scope rule, one cache and one quota. There are no new MCP tools, so
`resource-scope.test.ts` needs no new rows. The existing rows cover the extended tool.

## What each asset is

### Stems

The kernel mixes each audible clip into its lane's buffer as well as into the master, in the same block
loop and from the same decoded samples. This has three consequences:

- **The master is unchanged.** The mix in a stems render is bit-identical to the plain render. A test
  checks this.
- **Same processing.** Each lane gets exactly the mix's gain, fades, automation and ducking. The ducking
  speech regions are the whole mix's, so the music stem ducks under speech as heard.
- **Lanes add up to the mix.** They are aligned to 0 and as long as the mix, as 16-bit stereo WAV.
  - At 48 kHz they are resampled like the mix.
  - They sum to the mix before the master soft-clip guard. The fixture's worst sample error is ≤ 2 LSB.
  - They are not loudness-normalized, because `loudnorm` and the limiter act on the master, not on lanes.

**Lanes:**

- `voice`: speech, the default role;
- `music`: `role: music`;
- `effects`: `role: sound`.

With `{by: "speaker"}`, the voice lane is split into one lane per speaker.

**Limits.** At most 16 lanes. Muted or zero-gain clips are left out, and so are empty lanes. Peak values
per lane are kept in the result.

### Labels and markers

`labels.txt` is in Audacity's format: `start\tend\tlabel`, in seconds with 6 decimals, sorted by start.
A point has start = end. It holds:

- **Chapters** as ranges, labelled `Chapter: <title>`.
- **Ad breaks** as points, labelled `Ad break: <label>`.
- **`[GAP]` silences** as ranges, labelled `Gap 12 s`. They come from the project's `gap` markers.
- **Each spoken line** as a range, labelled `Maya: <first six words>…`.
- **Review notes**, only with `{reviewNotes: true}`, labelled `Note (fix): <comment>`. These are the
  owner's notes in the rendered cloud version, plus agent notes (`add_review_note`) that were not
  dismissed and belong to the episode or that version.

`markers.json` holds the same facts, plus:

- the full clean line texts;
- the episode duration;
- `youtubeChapters`, a list of `0:00 Intro` lines for a YouTube description. YouTube itself requires at
  least 3 chapters of at least 10 s, the first at 0:00.

### Captions

Captions are built from the line text and its placed time (`render-assets.ts`, `captionCues`).

- **Text.** Captions show the clean script text: `<slow>`/`</slow>` and other tags, `[directions]`
  (including `[PAUSE n]`) and the `(split continuation)` suffix are removed.
- **Cues.** A cue has at most 2 lines of at most 42 characters, balanced, and lasts at most 7 s. Cues
  break after a sentence once they hold 12 characters or more, and after a clause (`,` `;` `:` `—`) once
  they hold 30 or more. A short cue stays up for 1 s if the next cue allows it. Cues never overlap and
  stay inside the mix.
- **Timing source.** When the take has a line check, cues are timed by the check's whisper.cpp words. A
  take is `app:/data/<job>.wav`, both in generated episodes and in the app's cloud versions. Otherwise,
  timing is proportional to word length across the take's used source range.
- **Matching words.** Script words are matched to heard words with the line-check aligner
  (`line-compare.align`, now exported). Near spellings such as "capshuns" for "captions" match. A word
  the recognizer missed is spread between its timed neighbours.
- **Split and trimmed clips.** A take split into pieces shares one word timeline. Each word goes to the
  piece that plays it, and words in cut ranges are dropped.
- **Speakers.** Muted speakers and music or effects clips get no captions. WebVTT gives the speaker as
  a voice span (`<v Maya>`).
- **Storage change (`line-checks.ts`).** Whisper words were not stored before. A check result now keeps
  `timed: [{word, start, end}]`, up to 5000 words. Checks stored earlier have no words, so their lines
  use proportional timing until they are checked again. `assets.captionTiming` reports
  `{whisper, proportional}` line counts.
- **Cache identity.** The cues are part of the render's identity, so a new line check gives a new
  render.

### Clips

A clip is cut sample-exactly (`atrim` on sample numbers) from the **delivered** mix. That is the
normalized or limited master when `normalize` was asked for. The clip then gets linear fades in and out
(`fadeMs`, default 50 ms, at most half the clip).

- **Format.** A clip is written as MP3, with the render's bitrate and ID3 tags whose title is the clip
  title, or as 16-bit WAV.
- **MP3 compensation.** An MP3 clip also gets the episode's MP3 true-peak compensation.
- **Bounds.** Each clip is 0.5 s to 15 min and must end inside the episode. All clips together are at
  most 60 min, and a render has at most 20 clips.

### Video

`render-video.ts` builds one still background frame:

- **With artwork**, the image is fitted over a blurred, darkened fill of itself. Artwork can be:
  - a public `https://` URL. It is fetched once through the existing DNS-pinned public downloader, which
    also covers redirects and blocks private addresses.
  - a `data:image/png|jpeg|webp;base64,` URL.

  Either way it must be at most 10 MiB and at most 8192 px on a side, and is checked with ffprobe. It
  is kept by content hash, which is part of the identity. It is swept a day after its render finishes.
- **Without artwork**, it is a colour card (`background`, default `#14161f`). It shows the show, the
  episode and the clip title, set with libass.

Each video is then made in three steps:

1. The video stream is encoded, and the AAC soundtrack is encoded in parallel.
2. The two are muxed with the tags and chapters, using `-movflags +faststart`.
3. Clip videos get the chapters that fall inside the clip, shifted to the clip's start.

**Encoding:**

- H.264 High, `yuv420p`, `veryfast`, CRF 24, capped by `maxrate`: 600 kb/s for a still, 1200 kb/s when
  animated.
- AAC 192 kb/s at 48 kHz, stereo.

| Look | fps | Keyframe interval | Tune |
| --- | --- | --- | --- |
| Still picture | 1 | 30 s | `stillimage` |
| Burned captions | 5 (captions land within 0.2 s) | 10 s | `stillimage` |
| Waveform (`showwaves` cline, mono, bottom 16 %) | 15 | 2 s | (none) |

- **Burned captions** use the same cues, rendered as ASS with DejaVu Sans. Their size is set so that 42
  characters fit the frame width, including Shorts. With a waveform, they sit above it.
- **`of`** chooses between `episode`, `clips` and `both`. The default is the clips when clips are given,
  else the episode.
- **Heavy steps run under `nice -n 10`**, so the API stays responsive.

## Bounds, quotas, cache

- **Identity.** A render with assets hashes the full asset plan into its key:
  - the lanes;
  - the markers document, including the notes;
  - the cues;
  - the clips;
  - the video look, including the artwork hash;
  - `ASSETS_VERSION`.

  Requests with no assets hash exactly as before, so existing W5 cache keys are unchanged (a test checks
  this). The derived content is frozen in the payload at request time, like the W5 plan.
- **Size.** These limits are checked before work starts:
  - each file obeys W5's 1.5 GiB limit;
  - all files together are at most 4 GiB (`RENDER_LIMITS.totalOutputBytes`), estimated from PCM sizes,
    MP3 bitrates and the video rate caps;
  - video is limited to 2 hours per render (`videoSeconds`), counting the episode and clip videos.
- **Time.** Renders with video get a 90 min wall-clock budget (`videoProcessMs`). The stale-requeue
  threshold uses the larger budget.
- **Quotas.** Asset renders count as renders under the W5 agent quotas: 2 in flight per principal, 4
  across all agents, 20 new per hour. Video renders also have a new
  `RENDER_QUOTAS.principalVideoPerHour = 4`, checked before the render is charged.
  `HourlyWindow.check()` was added for this. Cache hits, joining an in-flight render and owner renders
  are not metered.
- **Retention.** Asset files live in `renders/files/<key>/` and count toward the render's `bytes`, so the
  8 GiB LRU budget covers them.
  - Expiry and the 7-day sweep remove the folder.
  - If any listed artifact is missing, `get_render` reports `expired`, and a repeat request renders
    again. It is not served as a cache hit.

## CPU cost

A 32-minute, 1080p video, measured with `render-video.ts` itself (`renderVideo` on a 1920 s mix):

| Look | Apple M3 Pro, host | Image, linux/arm64, `--cpus=4` | Size |
| --- | --- | --- | --- |
| Still, title card | 28 s wall | 33 s wall, about 1 CPU-min | 47 MB |
| Burned captions, 5 fps | 40 s wall | 58 s wall, about 3.3 CPU-min | 52 MB |
| Waveform, 15 fps | 105 s wall | 167 s wall, about 10.5 CPU-min | 198 MB (busy test tone) |

- **Still videos.** The H.264 part costs only a few seconds. The single-threaded AAC encode is most of
  the time, about 60× real time.
- **x86_64.** This was not measured. A 4-core VPS is likely 1.5–2.5× slower than the arm64 image run:
  about 1 min for a still 32-min video, 2 min with captions and 5–7 min with a waveform.
- **Fit within limits.** A 2-hour waveform video would take an estimated 20–30 min, inside the 90 min
  budget. Its rate cap keeps it under 1.3 GB.
- **Stems, labels, captions and clips** are negligible next to that. Stems are a second kernel pass per
  clip, a few seconds per hour of audio.

## Image

The `Dockerfile` adds `fonts-dejavu-core`. Debian's ffmpeg already has libass, `showwaves` and
libx264, and `nice` comes from coreutils.

- **Build.** I rehearsed the build locally only: `docker build -t audio-studio:r3d-local .` passed.
  Nothing was pushed.
- **Tests in the image.** I ran the new test file inside the built image, with the sources mounted and
  the production `node_modules` (linux/arm64, 4 CPUs). All 7 tests passed, burned captions and waveforms
  included.

## Tests

`service/render-assets.test.ts` has 7 tests. The fixture is a published cloud version built from
ffmpeg tones:

- Maya's long tagged line, trimmed;
- Eli's reply;
- a ducked music bed with fades and +3 dB automation;
- an effects sting;
- chapter, gap and ad-break markers;
- an owner review note, an agent note, and a fixture line-check row with whisper words (one missed, one
  misspelled).

The tests:

1. **Stems.**
   - The lanes come out as voice, music and effects. Each is 12 s at 44.1 kHz, aligned to 0.
   - Their sum equals the mix within 2 LSB on every sample, and the mix is bit-identical to the plain
     render.
   - Music is at full level before speech, at the duck floor under it, and +3 dB after the swell.
   - Per-speaker lanes work, and a 48 kHz request resamples the lanes.
   - No provider calls, no spend.
2. **Labels.** The exact Audacity rows are checked: their format and order, and the chapter, line, note,
   gap and ad-break rows. `markers.json` is checked too, including `youtubeChapters`. Notes are
   excluded unless asked for.
3. **Captions.**
   - SRT and VTT syntax, sequential numbering and no overlaps.
   - At most 2 lines of 42 characters and 7 s per cue.
   - Tags and directions are stripped, and the text reads back exactly.
   - Whisper timing puts the first cue at 1.1 s (take 0.6 s − trim 0.5 s + placement 1 s).
   - The proportional line fills its clip, and VTT voice spans and escaping are correct.
4. **Caption units.** Split pieces share one take's words with none duplicated. A muted speaker is left
   out. Wrapping, SRT and VTT escaping are checked.
5. **Clips.**
   - The WAV clip is exactly 2 s. Its samples match the mix × a linear 100 ms fade-in/out envelope, and
     it starts and ends at 0.
   - The MP3 clip is 2.5 s with ID3 tags.
   - An out-of-range clip is refused with `invalid_clip`.
6. **Video.** Each video is checked with ffprobe.
   - **Still 1080p title card.** h264 High, yuv420p, 1920×1080 at 1 fps; AAC 48 kHz stereo at about
     192k; 12 s; Intro and Reply chapters; tags; moov before mdat.
   - **Shorts clip.** 1080×1920 at 15 fps, with https artwork from the injected downloader (fetched
     once), a waveform and burned captions; 3 s, with the clip's chapter.
   - **Square.** 1080×1080 at 5 fps, with data-URL artwork, for the episode and a clip.
   - **Refused.** Non-image artwork gets `invalid_artwork`, and clip video without clips gets
     `invalid_video`.
7. **Cache, scope, links and quota.**
   - **Cache.** A repeat request is a cache hit. With no assets, the W5 key is unchanged. A new line
     check gives a new identity.
   - **Links.**
     - A link for one artifact cannot open another, and a tampered expiry is refused (both 403).
     - Range requests return 206.
     - The bearer route returns 401 without a credential and 200 with the owner's. An unknown artifact
       returns 404.
   - **Scope.** A credential scoped to another show is refused on render, on `get_render` and on the
     artifact route.
   - **Quota.** The video-per-hour quota refuses a second video render, while joining the queued one
     still works. Other renders still count against the in-flight limit.
   - **Missing files.** A deleted asset file causes a re-render on request, and `get_render` reports
     `expired`.

**Other tests changed:**

- `line-checks.test.ts`: the stored check keeps the timed words.
- `mcp-registry` snapshots, updated deliberately:
  - the `render_episode_mix` input options and description;
  - `get_render`'s description and the `artifacts` output (both tools);
  - the four artifact routes.

  Nothing else changed.

**Gate.**

- `tools/check.sh`: ok, **558 tests** (baseline 551 + 7).
- Biome was run on the changed files only and is clean for them.
- `tsc` is clean.

## Files

- **New:**
  - `service/render-assets.ts` (pure: lanes, markers and labels, cues and captions, ASS);
  - `service/render-video.ts` (ffmpeg: background, video, clip cut);
  - `service/render-assets.test.ts`.
- **Changed:**
  - `service/renders.ts` (options, planning, artwork, execution, artifacts, routes, MCP);
  - `service/line-checks.ts` (stores timed words);
  - `service/line-compare.ts` (exports `align`);
  - `service/media.ts` (`runProcess` takes a `cwd`);
  - `service/quotas.ts` (`principalVideoPerHour`, `HourlyWindow.check`);
  - `service/server.ts` (`artworkDownload` option);
  - `service/line-checks.test.ts`;
  - `service/__snapshots__/mcp-registry.test.ts.snap`;
  - `Dockerfile`.

## Not done / limits

- **App "Exports" list.** Not built: it would not be trivial. The app has no service-render client at all
  (W5 left it out too). A list under ⋯ / Produce needs:
  - an owner route source;
  - contract UI;
  - native runs on macOS and iOS.

  Agents and the owner get every file through `get_render` and the HTTP routes.
- **Stems are individual signed URLs, not a zip.** That avoids storing the audio twice.
- **No stem normalization.** Stems are pre-master and pre-loudness. With `normalize`, they will not sum
  to the delivered (normalized) mix.
- **Caption timing without a line check** is proportional. It is decent for TTS, but leading or trailing
  silence in a take shifts it slightly. Run `check_episode_lines` first for word timing.
- **Other ffmpeg builds.** Burned captions depend on libass finding DejaVu Sans; elsewhere (for example
  macOS dev) fontconfig falls back to another font.
- **YouTube chapters** come from the description timestamps (`markers.json.youtubeChapters`). YouTube
  ignores the MP4 chapter track. The MP4 also carries a QuickTime chapter text track when there are
  chapters.
- **x86_64 timings are estimates.** Only arm64 was measured, on the host and in the image.
