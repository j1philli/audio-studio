# W5: service-side mix export (run-report item 8)

The service can now render an episode's finished mix to **MP3** or **WAV**, for agents (MCP) and for
the owner or agents (HTTP). That gives the owner a direct way to get an MP3 for Spreaker without
opening the native app. Rendering uses only ffmpeg and audio already stored on the service. It never
calls a provider and never spends credits.

## What gets rendered

The source is chosen in this order:

1. `versionId`, a cloud branch (a retained proposal or the head).
2. If only `episodeId` is given, the episode's **published head**.
3. If there is no head, the **completed generated audio** (`studio/episode-project.ts`).

This is the same order `create_episode_context` uses. The project's current state goes through the
app's own `renderSpec` (`studio/model.ts`), with no solo. The resulting plan is then mixed by
`service/render-mix.ts`, a line-for-line port of the native kernel `StudioAudioEngine.Mix.fill`
(`studio/modules/apple/AudioEngine.swift`). The port keeps:

- **Clock.** 44.1 kHz stereo. Seconds are rounded to frames as Swift's `.rounded()` does.
- **Placement and trims.** `start`, `sourceStart` and `sourceEnd` are converted to frames. Reading past
  the end of a source gives silence.
- **Gain.** Per-clip `gain`. Mute and solo come from `renderSpec`: a muted speaker's clips get gain 0
  and are skipped, and muted speakers are left out of the ducking voice regions (`mergedSpeech`).
- **Edge guard.** A 132-frame click guard at every clip edge.
- **Fades.** Linear `fadeIn` and `fadeOut` on the clip's original clock (`mix.clock` offset and span),
  so fades on split clips stay continuous.
- **Ducking.** Music beds duck to `floor` over the merged speech regions, with linear `attack` and
  `release` ramps. This is the same envelope as `mixGain`/`duckGain` in `studio/mix-controls.ts`, and the
  tests check the rendered samples against `mixGain` directly.
- **Summing.** Clips are summed in float, then pass the master soft-clip guard (W10: identity up to
  −1 dBFS, a tanh knee above it, so boosts cannot hard-clip) on the way to PCM16. Peak and clipped-sample
  counts describe the sum before the guard; `limited` counts the samples the guard reshaped. See
  `round2/w10-mix.md`.

Sources are decoded once per render to 44.1 kHz stereo PCM16, the same normalization the app does.
Mono sources, such as generated 24 kHz speech, are **duplicated into both channels at unity**. This
matches Core Audio's mono-to-stereo conversion; ffmpeg's default `-ac 2` would cut them by 3 dB. The
master is mixed block by block (16384 frames), so memory stays bounded and the event loop keeps
running. The kernel mixes one hour of audio with 600 clips plus a ducked bed in about 3 s of CPU.

## Outputs

- **WAV:** 16-bit PCM stereo at 44.1 kHz (default) or 48 kHz. Tags go in the RIFF INFO chunk.
- **MP3:** libmp3lame CBR at 128, 160, 192 (default), 256 or 320 kbps, with a Xing/Info header. It
  carries ID3v2.3 tags:
  - TIT2 = episode title
  - TALB, TPE1 and TPE2 = show name
  - TCON = Podcast
  - COMM = provenance (for example "Voices by Fish Audio")
  - `TXXX:episode_id`
  - `TXXX:credits`, holding the music attribution text for audible credited assets, built the same way
    as the app's `attributionText`

  Chapters are written as **CHAP + CTOC** frames.
- **Chapters / ad breaks.** The marker model is still being added by another workstream, so
  `readChapters` reads it tolerantly. It looks for arrays named `chapters`, `markers`, `breaks` or
  `adBreaks`, first on the project and then on the episode record. Each entry can have:
  - a time in `at`, `start`, `time`, `position` or `offset`
  - an optional `end`
  - a name in `title`, `label`, `name`, `text` or `comment`
  - a type in `kind`, `type` or `role`

  Review notes (`fix`/`keep`) and deleted entries are skipped. A point marker runs until the next
  marker. Ad breaks with no name are titled "Ad break". Once the real field lands, nothing else needs
  to change, as long as it uses one of these names.
- **Loudness (optional, `normalize: true`, off by default).** Two-pass EBU R128 `loudnorm`
  (I=−16 LUFS, TP=−1.5 dBTP, LRA=11) with `linear=true`. The measured input loudness is returned.
  Silent mixes skip normalization and report `applied: false`.

## MCP tools (both have `access: read` and are resource-scoped)

`render_episode_mix` takes `{episodeId? | versionId?, format: "mp3"|"wav", normalize?, sampleRate?: 44100|48000, bitrate?}`.

- It returns a task: `{renderId, status: queued|running|succeeded, cached, source, versionId, duration, …}`.
- Scope: the episode and/or version must be inside the credential's shows and episodes.
- It is idempotent. An identical request returns the same `renderId`: `cached: true` when the file
  already exists, or it joins the render already in progress.

`get_render` takes `{renderId, ttlSeconds?: 60..86400}`. It returns:

- `status`, `progress`, `bytes`, `peak`, `clipped`, `loudness`, `chapters`, `attribution`, `filename`
  and `mimeType`;
- `downloadUrl`, an HMAC-signed link that needs no credential and is valid until `expiresAt`
  (default 1 hour);
- `fileURL`, which needs the bearer credential.

The scope check is by render, and render maps to episode and then show (`ScopeTarget {render}` in
`resource-scope.ts`). Status `expired` means the file was evicted; calling `render_episode_mix` again
re-renders it.

## HTTP routes

| Access | Route | Purpose |
| --- | --- | --- |
| principal (owner, or agent with `read` + resource scope) | `POST /v1/renders` | Same body and response as `render_episode_mix`. |
| principal | `GET /v1/renders/:id[?ttl=]` | Same as `get_render`. |
| principal | `GET`/`HEAD /v1/renders/:id/file` | Download, with Range support. |
| public (signed) | `GET`/`HEAD /v1/renders/:id/download?expires=&sig=` | Expiring capability link. Tampered or expired links return 403 (`invalid_link` or `link_expired`). |

The signing key is a random 32-byte secret stored in `settings` under `render.signing-key`.

## Cache, jobs, bounds and quotas

- **Cache identity.** The key is the SHA-256 of the stable JSON of:
  - the kernel and encoder versions;
  - the render plan, with every source path replaced by the **content hash** of its audio (the
    cloud blob hash, or the SHA-256 of the generated line WAV);
  - the tags, the chapters and the output options.

  Each key has one row in the new `renders` table (migration **v4**, in `renderTables`). Files live
  at `DATA_DIR/renders/files/<key>.<ext>`.
- **Jobs.** Renders run in an in-process queue, one at a time. A row is claimed with an atomic
  `queued→running` update and heartbeats while it mixes.
  - The request freezes the plan, sources and tags in `payload`, so regenerating the episode
    afterwards cannot change a queued render.
  - `startBackground` resumes the queue and requeues renders that went stale while running.
    `stopBackground` stops at the next block and requeues the render that was in progress.
- **Bounds** (`RENDER_LIMITS`, re-exported from `limits.ts`):
  - ≤ 7200 s of mix and ≤ 2000 clips (the editor's own limits);
  - ≤ 6 h of distinct audible source audio;
  - output ≤ 1.5 GiB (estimated before any work starts);
  - 30 min wall clock per render;
  - every ffmpeg process has a timeout.
- **Quotas** (`RENDER_QUOTAS` in `quotas.ts`):
  - For agents: at most 2 renders queued or running per principal and 4 across all agents, and at
    most 20 new renders per principal per hour. A refusal is a 429 with code `quota_exceeded`.
  - Owner renders and cache hits are not metered.
  - Retained files are capped at 8 GiB. Beyond that, the least recently used files are expired.
  - `sweepStorage` (run hourly) expires files untouched for 7 days and removes abandoned work
    directories.

## Not done

- No app "Rendered files" entry. It would not have been trivial: it needs new contract/UI work, and
  the native app already has its own export flow.
- Renders are not deduplicated across service instances that share one data directory, beyond the
  atomic claim.
- WAV output carries tags but no chapter markers, because there is no widely supported WAV chapter
  chunk.

## Tests (`service/renders.test.ts`, 9 tests; all fixtures are ffmpeg-generated tones, and Fish is never called)

- **Golden WAV.** Checks sample by sample, against both hand values and the app's `mixGain`:
  - placement at exactly 1.0 s, including the edge guard;
  - trim, using a staircase source to check the source range;
  - half gain;
  - the muted speaker is silent and does not duck the bed;
  - the bed's attack, floor and release around speech;
  - the sting's linear fade-in.

  The same test asserts that no provider was called and that `store.used()` did not change.
- **MP3.** Checks CBR 128 kbps, ID3 title/album/artist/genre/`episode_id`, and CHAP/CTOC chapters from
  markers (the review note is excluded). The download works through the signed link.
- **Cache.** A repeat request by episode, by version and over HTTP POST returns the same render with
  `cached: true`. A 48 kHz request is a separate render with the right sample rate.
- **Normalize.** A quiet sine on a retained branch is measured again with `ebur128` after rendering and
  lands within ±0.5 LU of −16 LUFS.
- **Signed links.** Range requests return 206. Tampered and expired links return 403. The bearer route
  without a credential returns 401.
- **Scope.** A credential scoped to another show is refused (`out_of_scope`) when it renders by
  episode, renders by version, calls `get_render`, or uses either HTTP route. An episode in scope with
  no audio returns `not_ready`.
- **Quotas.** The third in-flight agent render is refused with `quota_exceeded`, and a repeated request
  joins the existing render.
- **Generated episode.** Renders from 24 kHz mono line recordings, upmixed at unity, with the pause
  gaps in place.
- **Unit.** `readChapters` is tolerant of the different marker shapes, and the plan bounds are
  enforced.

Other tests changed:

- `mcp-registry` snapshots: two new tools and six new routes, with no other diffs.
- `resource-scope.test.ts`: the scope table now covers both new tools.
- `migrations.test.ts`: v4 adds an empty `renders` table.
- `pairing.test.ts`: the latest migration is no longer hard-coded to 3.

**Gate:** `tools/check.sh` passes with 469 tests (baseline 460 + 9). No native code was touched, so
no macOS/iOS runs were needed.
