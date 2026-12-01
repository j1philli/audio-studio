# W4: script cues and the owner's licensed music

This answers run-report item 7: `prepare_episode` had no way to mark ad breaks, chapters or music. Music could
only come from Openverse (CC0/BY), not from the show's own licensed library.

## Script cues

A cue is a **whole line** in brackets. A cue is never sent to TTS and adds nothing to the credit reservation.
It ends the current speaker turn.

| Cue | Meaning |
| --- | --- |
| `[AD BREAK]`, `[AD BREAK: label]` (also `[MIDROLL]`) | An ad-break marker (mid-roll seam) at that point. |
| `[CHAPTER: title]` | A chapter marker at the start of whatever follows. |
| `[MUSIC: <ref> \| <action> \| <settings…>]` | Places a music library track on the `Music` lane. |

- **Cue keywords are case-insensitive.** `[ad break]` is a cue.
- **Delivery tags stay text.** A tag inside a spoken line (`Maya: Hello [AD BREAK] there`) is spoken text. So is a lowercase or mixed-case tag on its own line, such as `[pause]` or `[Laughs]`; it continues the current turn, as before.
- **Unknown cues are issues.** An all-caps whole-line tag that is not a cue (`[SFX: door]`, `[BREAK]`) is reported, for example: `Line 2: unknown cue [SFX: door]. Use [AD BREAK], [AD BREAK: label], [CHAPTER: title] or [MUSIC: track | action].`

### Music cues

- **`<ref>`** is a music library item id, its catalog source id (the Openverse `sourceId`), or its title (case-insensitive). If a title matches more than one item, that is an issue, and you must cite the item by id.
- **`<action>`** is one of `bed start`, `bed stop`, `sting`, `intro` or `outro`. Spaces, `_` and `-` are interchangeable.
- **Settings** follow, separated by `|` or `,`. Each is written `key value`, `key=value` or `key: value`:
  - `gain 0.4` or `gain -6dB` (linear 0–1, or dB at or below 0). Since W10: up to `gain +12dB` (3.98); see `round2/w10-mix.md` for `in`/`out`, `attack`/`release`/`hold`, `swell`/`dip`, `[GAP n]` and `[PAUSE n]`.
  - `duck` (25% floor), `duck 0.2` (floor), `duck off` or `no duck`
  - `fade 2`, `fade in 1`, `fade out 3`
  - `length 8` (trims the track; for a bed, it caps the bed)
  - `overlap 1` (the next speech starts this many seconds before a one-shot ends)

Examples: `[MUSIC: Signal Theme | intro | length 6 | overlap 1.5]`, `[MUSIC: Bed | bed start, gain 0.25]`,
`[MUSIC: Bed | bed stop]`.

The following are reported as issues. Generation is refused until they are fixed:
- a missing ref or action, an unknown action, or an unknown or out-of-range setting;
- a `[CHAPTER]` without a title;
- `bed stop` with no bed playing, or `bed start` for a bed that is already playing;
- an unresolved ref. That message names `import_owner_music`, `find_music_sources`/`import_music_source` and `list_music_library`.

### Structured cues

`prepare_episode` also accepts `cues: [{afterLine, kind, label?, gap?, music?}]`. Its fields:
- `afterLine` is the number of spoken lines before the cue: 0 is before the first line, N is after the last.
- `kind` is `ad_break`, `chapter` or `music`.
- `music` is `{ref, action, gain?, duck? (bool | floor), fadeIn?, fadeOut?, length?, overlap?}`.

These cues are equivalent to inline cue lines. At the same `afterLine`, structured cues follow inline cues.
Problems are reported as `cues[i]: …` issues. `adBreakGap` (0–30 s) sets the default gap at ad breaks.

### Timeline layout (`studio/episode-project.ts`)

- **Pauses.** Lines are separated by `pause`, as before. A seam without cues keeps the original float order, so the bytes and hashes of projects without cues are unchanged, and those projects have no `markers` key.
- **Ad breaks.** An `[AD BREAK]` seam uses its gap instead of the pause: the cue's `gap`, else `adBreakGap`, else `pause`. The marker sits at the middle of that gap, and the gap is stored on the marker. At the start or end of the episode, the gap is 0 unless one is set.
- **Chapters.** A chapter marks the time of whatever follows it: the next line, or a sting or intro.
- **One-shots.** `intro`, `outro` and `sting` take up their length (the track, or `length`) minus `overlap`. The defaults are gain 0.8 and no duck. A one-shot has no fades, except a trimmed one, which gets a 1 s fade-out.
- **Beds.** A `bed start` … `bed stop` pair (or `bed start` to the episode end) lies under the speech. If the bed outlasts the track, the track loops as several clips that share a `mix.clock`, so the fades span the whole bed. The defaults are gain 0.3, fade in 1 s, fade out 3 s, and ducked with the app's 25% floor (attack 0.2 s, release 0.6 s). Ducking uses the existing `ClipMix.duck` and `mergedSpeech`.
- **Music clips.** Music clips have `role: "music"` and speaker `Music`, which is one lane. Their ids continue after the line ids. Each track becomes an asset with its `credit`.
- **Markers.** `Project.markers?: {id, kind: 'ad_break'|'chapter', at, label, gap?}[]` is stored in the project model. It passes through the packed document (validated in `document-codec.ts`) and agent contexts (`service/agents.ts`). Exports can read it from there. Edits do not move markers yet; a ripple edit leaves them at their absolute times.

### Service (`service/production.ts`)

- **Live resolution.** Cues are stored on the episode (`cues`, `adBreakGap`). They resolve against the live music library until `generate_episode` runs. Generation then freezes `musicRefs` (ref → id), so a later import with the same title never re-points a generated episode.
- **Episode output.** `get_episode` and the manifest return the resolved `cues` and the cited `music` records. The agent view shows only id, title, source and duration.
- **Cloud seed.** `prepare_sync_episode` registers the cued music's existing verified sync audio as snapshot media.
- **App.** The app (`studio/sources-production.ts`) downloads the cued tracks with their hashes and keeps their credits when it opens a generated episode.

## Owner's licensed music

1. Upload the track as PCM16 WAV through the existing sync upload. Call `begin_sync_audio_upload`, then `PUT /v1/sync/uploads/HASH/GEN/parts/i`, then `POST …/finish`. `duration` means PCM frames ÷ sample rate. Since W11 (`round2/w11-editing.md`), begin and finish accept it within ±0.001 s (or one 44.1 kHz frame, whichever is larger) and store the measured value; before finish, a corrected re-begin replaces the pending manifest; registering an already finished identical file returns its status.
2. **MCP `import_owner_music`** (`generate` scope) or **HTTP `POST /v1/music/owner`** (owner) takes:
   - `requestKey`, `audioHash`, `title`, and optionally `creator`, `source` (https) and `attribution`;
   - `license: {licensor, name, type: library|sync|commissioned|owned|creative-commons|other, url?, excerpt?, territory?, expires: YYYY-MM-DD?}`. Either `url` or `excerpt` is required;
   - optional `document: {name, contentType: application/pdf|text/plain|image/png|image/jpeg, data: base64}` of at most 4 MiB. Its contents are checked against the declared type.

   The track is normalized to stereo 44.1 kHz PCM, the same as Openverse imports, and stored in `music_imports`. Imports are idempotent per `requestKey`, and the same key with different content is refused. Progress is in `get_music_import`. The credit has `catalog: "owner"` and an `ownerLicense` record. The document is kept under `music-licenses/<sha256>`.
3. **MCP `list_music_library`** (read) and **HTTP `GET /v1/music/library?source=all|owner|openverse&q=`** list the retained items. Each has `source: "owner"` or `"openverse"` and its license record.
4. **`GET /v1/music/licenses/<sha256>`** (owner) returns the license document.
5. **`find_music_sources`** takes `source: all|owner|openverse`, which defaults to `all`. Owner matches come first, on page 1. Every item now carries `source`.
6. `POST /v1/music/import` with an owner item's id returns the retained record, which lets the app preview and place it. The music screen shows a **Your licensed music** section with these fields:
   - licensor, license name and type
   - territory and expiry
   - excerpt and license link
   - document name and attribution
   - a preview button

## App

- **Timeline.** An accent line marks each ad break and chapter, with an `AD`/`CH` seek flag (`timeline-cue-<id>`).
- **Score.** A cue row (`score-cue-<id>`) sits before the passage it precedes. `ScoreRow` gained `markerIndex`, and `Workspace` gained `episodeMarkers`.
- **Music screen.** It shows the owner tracks above the public sources (`owned-music-<id>`, `owned-license-<id>`).

## Tests

- `studio/tests/script-cues.test.ts` covers:
  - all cue kinds and settings;
  - malformed and unknown cues;
  - tags inside lines left alone;
  - structured-cue equivalence and structured-cue errors;
  - reference resolution, ambiguity and bed balance;
  - project placement: markers, the looping ducked bed, the trimmed intro and the outro with no duck;
  - the packed archive round trip and the workspace score rows;
  - byte-identical projects without cues.
- `service/owner-music.test.ts` has two tests:
  - The first covers the library-level import: the failed-then-retried upload, the license record and document, stereo normalization, idempotency, a conflicting key, search and resolution, the app preview by id, and validation.
  - The second runs end to end over MCP and HTTP: upload, `import_owner_music`, `list_music_library`, `find_music_sources source=owner`, the library and license routes, the missing-reference issue and refused generation, a cued episode generated with fixture Fish, and frozen refs. It checks the markers and the ducked bed in `episodeProject`, then `prepare_sync_episode`.
- `studio/tests/music-workflow.test.ts` covers the owner tracks and their license on the music screen.
- The MCP `tools/list` snapshots were updated deliberately for the new tools, the `find_music_sources` `source` input and the `prepare_episode` cues/`adBreakGap` input. The resource-scope table lists the two new global tools.
- No test calls Fish or Openverse. The music transport and download in the service test throw if called.
