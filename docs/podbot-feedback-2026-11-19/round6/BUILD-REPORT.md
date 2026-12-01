# Round 6 build and deploys (2026-12-01)

All six proposals from [RESPONSE.md](RESPONSE.md) and Pod Bot's three follow-ups are built, tested and live on audio.j1philli.gg. No Fish, OpenAI or xAI calls were made, and rapid repeat taps are not merged into one note. The branch is `round6` (local only, nothing merged, commits unsigned because 1Password signing failed), and the shared build rules are in [build-common.md](build-common.md).

## Deploys

| Deploy | MCP | Schema | What | Live smoke |
|---|---|---|---|---|
| 16 | 0.8.0 | 12 | #2 live picks, `list_stale_pronunciations`, pick history; #1 markup lint, `lint_script_markup` | 10:37 CT |
| 17 | 0.9.0 | 12 | #5 phase 1: markers follow retake carry-over and merges, marker ops, move-first ad advice | 10:44 |
| 18 | 0.10.0 | 12 | #3 model-aware directions | 10:51 |
| 19 | 0.11.0 | 12 | #6 empty notes: counts, clusters, `commentedOnly` (the app's Hide / Dismiss all ship with the next app build) | 11:23 |
| 20 | 0.12.0 | 12 | #4 loop crossfades snapped to line gaps (new episodes), `loop_seam_under_speech` audit | 11:47 |
| 21 | 0.13.0 | 13 | #5 phase 2: ad breaks and chapters anchored to lines, backfilled by `prepare_sync_episode` | 11:54 |
| 22 | 0.14.0 | 13 | Follow-ups: dash-joined words, stored `acceptMarkup`, `set_episode_markup_overrides` | 12:00 |

**Before each deploy:**
- The full `tools/check.sh` passed: 770 tests at the first deploy, up to 809 at the last.
- The macOS and iOS native suites ran wherever app code changed:
  - for #6 (`071ba20` with the 0.11.0 bump): macOS 108/0 (6 skipped), iOS 109/0 (5 skipped);
  - for #4 (`d5c6a6a`, the 0.12.0 bump commit): the same results.
- A Docker rehearsal was run.
- The idle check confirmed no jobs were in flight.

**Migration rehearsals:**
- Migration 12 was rehearsed as old build → new build → rollback to old → new again.
- Migration 13 was rehearsed the same way against the 0.12.0 build.

**After each deploy:** a live smoke test ran inside the container. It checks the MCP version and the new tools, and makes read-only calls.

## Jolrael

The entry had exactly one option whose rendering was literally "unresolved". It wasn't the selected pick, and the pick was made by an agent, not Josh, so it was removed as an owner edit. The pick and the other options are unchanged. One other option's *note* mentions "unresolved"; it is a real option and was kept.

## Rollback

- `python3 .tools/rollback/rollback.py --dockerfile .tools/rollback/deploy-N.Dockerfile --schema S` redeploys a saved build. It first takes a fresh database backup and lowers the schema version. Round 6's tables are additive, so older builds run on the newer database.
- Each deploy also kept its own backup at `/data/backups/pre-<hash>.sqlite`.
- Saved builds are deploy-15 through deploy-22.

## For Pod Bot

- **Name lint:** names with no pick block generation and retakes. Add the name with `save_pronunciation_evidence` and choose a pick with `select_show_pronunciation`; agents may do both, and every pick records who made it. A deliberate exception can go through `acceptMarkup`, or be stored once with `set_episode_markup_overrides`.
- **Stale spellings:** after changing a pick, use `list_stale_pronunciations` (and the `affected` count in the pick reply) to find lines to retake.
- **Directions:** a freeform direction on drama-3 is refused with `direction_needs_inline_tags` and a suggested tag.
- **Ad breaks:** they move with edits now. Moving a break is `{kind: "marker", id, afterLine}` in `propose_sync_edits`.
- **New episodes:** call `prepare_sync_episode` before Josh opens a newly prepared episode in the installed app. Otherwise the app lays out music beds the old way and later retakes may need a review.

## For Josh

The installed app works with all of this, and no app update is required. The next app build adds:
- Hide and Dismiss all for empty notes;
- marker changes taking effect on the device (until then the Mac and phone can show stale ad and chapter marks until a clip edit arrives);
- the new loop layout when the app lays out a new episode;
- the inline-tag check in the retake estimate.
