# Replace a music clip and retire a track

## Swap on the live timeline

1. Get `liveVersion` from `get_episode_history`. Read that version with `get_sync_version` and find the music clip, its asset ID and its span. Use `list_music_library` to find the replacement's full ID.
2. Preview with `swap_music_clip`. Agents need `propose` and permission to apply edits automatically. Owner MCP clients supply their persisted device UUID as `device` when applying.
3. Check the returned `from`, `to`, `span`, `gain`, `pieces` and `remainingClips` (other uses of the original asset). For a loop, any piece selects the continuous bed. If two independent cues overlap, use a clip ID.
4. Persist the request key and repeat the preview arguments with `dryRun: false`. After a lost reply, retry with identical arguments and key. If live moved, read the new timeline before trying again.
5. Check the new `version` in history and listen with `render_episode_mix`. For a review fix, call `address_review_note` separately with the note's entity ID and an edit link to this version.

| Swap argument | Meaning |
|---|---|
| `episodeId`, `track`, `requestKey` | Required episode UUID, replacement library UUID and unique request key |
| `clip` or `at` | Exactly one clip ID or timeline second |
| `expectedLiveVersion`, `fromTrack` | Optional guards against changing the wrong version or track |
| `trackStart` | Source seconds to skip on each play, default 0 |
| `gain` | Default `match` compensates for the difference in whole-track integrated loudness, capped at +12 dB. Missing measurements leave the gain unchanged. Use `keep` for the original gain. |
| `label`, `device`, `dryRun` | Optional history label, owner device and preview flag (default false) |

The service trims or loops the playable region to cover the original start and end. It copies fade curves, ducking and automation on their original clock and rebuilds internal loop crossfades. Inconsistent per-piece mixes or broken seams are refused. Piece IDs are reused in time order. A conflicting late device edit to a replaced recording stays available for comparison.

Applying publishes a new live edit with the old version as parent. Older recordings remain in the archive for history, review playback and restore. The original production script and frozen generation cues stay intact. Rebuilding from that script can therefore use the original track again.

## Hide or restore a track

Call `hide_music_track` with `trackId` and an optional `reason`. This changes the shared library for every show. Agents need `generate` without show or episode restrictions. A restricted agent receives `out_of_scope` and should ask the owner to make the change.

The response lists episodes whose live timeline uses any import of the same recording. New cue resolution, searches and swaps exclude hidden tracks. Refresh cached library searches on devices. Previously generated episodes, usage history, archive audio and license documents remain available.

To undo, find the ID with `list_music_library({includeHidden: true})` and pass `hidden: false` to `hide_music_track`. Only the owner can restore a track the owner hid. If the owner hides a track an agent already hid, the service records the owner and reason, preserves the original timestamp and returns `changed: true`. An agent attempting to undo that decision receives `owner_hidden`.

## Service rollout

After approval, deploy the service normally. Startup migration 17 adds `music_hidden`. No audio conversion or client update is required. For a rollback to schema 16, back up the database and lower the schema version with the deployment rollback helper (`--schema 16`). Older builds ignore hidden status. The rows survive a return to schema 17.
