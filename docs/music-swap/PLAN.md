# Music swap and hidden library tracks (Dec 12, WIP handoff)

Request: Pod Bot / Josh, Dec 12 4:55 PM MT. Strixhaven 1 (cb31e7a7…, live e175927f…): swap Honour Among
Thieves (82ba9b30, ~2:39–5:07) for Streetlight Serenade (82204db1), review note 8587c1c4 on L8, then hide
82ba9b30. Do not run it, deploy, merge, install or bump versions.

## State
- `service/music-swap.test.ts`: the failing tests (8 fail, 1 fixture check passes; nothing implemented yet).
- Worktree setup: `.tools/bun` symlinked to the main checkout's; `bun install` done; run checks with
  `EXACT=~/Documents/Dev/audio-studio/vendor/exact BUN=$PWD/.tools/bun/bun-darwin-aarch64/bun sh tools/check.sh`.

## Design (as the tests expect)
### `swap_music_clip` (service/sync-api.ts syncTools; access propose, archived refused, scope episode)
Input: episodeId, clip | at (timeline second), fromTrack? (guard), track, trackStart? (default 0),
gain 'match' (default) | 'keep', expectedLiveVersion?, requestKey, label?, device? (owner MCP), dryRun?.
- The bed = the named clip plus every music piece with the same assetId, speaker and loop clock
  (`start - mix.clock.offset` and `clock.span` equal). Coverage = [min start, max end].
- New layout (pure helper, e.g. service/music-swap.ts): straight play if the track from trackStart covers the
  span (one clip, no clock/splice: trimmed); else loop the `loopRegion({inPoint}, track)` region with the
  layout's seam rule (CUE_MUSIC_DEFAULTS: available >= 16 s → min(4, available/3), else 0.25; ≤ available/2)
  and `seamPlan` from studio/episode-project.ts (export it; pure) over the project's merged speech on the bed
  clock and [GAP] markers. Each piece copies the named clip's fadeIn, fadeOut, duck, automation, curveIn/Out
  exactly; splice/clock as episodeProject's `place` builds them (clock span = coverage).
- Ids: reuse the old pieces' ids in time order (the named clip keeps its id); extra pieces get placeholder
  ids that `commit` renumbers; surplus old pieces are removed. Add the new asset (peakBins, credit); drop the
  old asset from the current state when unused (history keeps it). Add the track's media entry
  {src, hash, bytes, duration} from the library record to snapshot.media.
- gain match: newGain = oldGain · 10^((oldLUFS − newLUFS)/20), clamped to GAIN_LIMIT, from
  `production.loudness.ensure('blob:'+hash, audio.path(hash))` measured BEFORE `edits.action` (the action
  runs in a transaction); unmeasurable → keep, reported.
- Landing: like `landOperations` (anchors.settle, commit, versions.publish base=head, recordPublication,
  supersede, onLive kind 'edit'); idempotent through `edits.action(..., 'swap-music', payload, …)`.
  Codes: clip_not_in_live, not_music, no_music_at, ambiguous_clip, wrong_track, same_track, track_not_found,
  track_hidden, live_moved (Conflict, details liveVersion), no_change.
- Reply: dryRun, episodeId, from {track,title}, to {track,title}, span {start,end,seconds}, looped, trimmed,
  gain {mode, from, to, fromLoudness, toLoudness}, pieces [{clip,start,end,sourceStart,sourceEnd}],
  version, liveVersion, previousLiveVersion (null on dry run), plus the usual edit view fields.
### `hide_music_track` (service/creative-api.ts; access generate, archived none, scope global)
Input: trackId, hidden (default true), reason?. Soft hide in a new `music_hidden` table (migration v17 in
service/migrations.ts + an idempotent `addMusicHiddenTables` the MusicLibrary constructor also calls).
`library()` and `references()` (new cues, owner search, /v1/music/library) leave hidden tracks out;
`record()` keeps returning them (generated episodes, renders, existing versions); the license-document route
must still find hidden tracks. list_music_library gains includeHidden (items get hidden: boolean).
Reply: trackId, title, source, hidden, changed, hiddenAt, liveEpisodes [{episodeId,title}] (live versions
whose body cites the track's src). swap_music_clip refuses a hidden target.
- Schema 16 → 17: update tests that assert `migrate(db)` is 16 (episode-archive, live-episode,
  note-reviews). Rollback to deploy-34 then needs `rollback.py --schema 16`.

## Still to do
Implement, get check.sh green (watch mcp-surface/registry snapshots), reviewer round (Opus, Sol, Fable,
Astra, Grok, Neon, Argon), read-only check of the Strixhaven 1 bed in prod, commit, push, draft PR.
