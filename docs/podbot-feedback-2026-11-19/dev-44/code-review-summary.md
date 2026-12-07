# DEV-44 slice 1 code reviews: summary (Dec 6)

All reviewers reviewed commit `1d38836` against the brief in `code-review-brief.md`.

| Reviewer | Model run | Verdict |
|---|---|---|
| Opus | claude-opus-5-5 | Blocking: production-only adoptions undone by `followLive` (also from read paths). Should-fix: ripple treated as content, split + ripple refused, restore retry, agent timing overlap unannounced, take update outside the transaction. |
| Fable | claude-fable-5-2 | Blocking: a stale ripple undoes a retake; a shared ripple counts twice and equal moves drop. Should-fix: restore retry, `choose` writes no `cloud_choices`, app `/adopt` undone by later live moves, music split duplication, `overwrote` lists ripples, `onLive` swallows errors. |
| Sol | gpt-6.2-sol | Blocking: a stale move undoes a retake; anchored notes fail the merge; restore/choose retries; live and takes not atomic; headless adoption; prepare seeds for a disabled connection. Should-fix: restore marker times, legacy Apply, history and render provenance, legacy keys, owner activity. |
| Astra | gpt-6.2-astra | Five blocking: a stale move undoes a retake and equal shifts; adoption success while live and production disagree; headless retry; seeding stale or archived; restore and choose retries. |
| Grok | grok-4.7 | Blocking: markers keep pre-shift times after a merge. Should-fix: past 7200 s, splits not carried by ripple, `followLive` swallowed, merged tips in History, headless `expectedTakeId`, the console's restore author. |
| Neon | gemini-4-neon (run as gemini-4-neon-high) | Blocking: anchored notes crash stale merges; fast-forward restore retry; `liveHistory` writes on read; shift composition; markers orphaned after a ripple. Should-fix: identical publishes report unpublished, seeding authority, headless adoption, activity, music-match retries, `/resolve` choose, `/retain` in aside. |
| Argon | **not counted**: requested gemini-pro-orchestrator-argon; after the quota reset the provider ran gemini-flash-worker-agy | A substitute review, recorded but not counted. Its five findings overlap the others (merge bundling and ripple, note history, fast-forward restore, music-match retries, seed anchors and merge marker base). One new point was adopted: a merge-mode restore now merges the restored version's notes. |

## What changed (all adopted)

**Merge (`studio/sync-merge.ts` `mergeOntoLive`), rewritten** (all six reviewers):
- A clip's recording, trim and text merge apart from its place. A side that only moved or rippled a clip never brings back its old take.
- Place = base start + the ripple of every merged length change before it (counted once, so a retake both sides hold ripples once) + each side's own move. Independent equal moves add up.
- New passages (splits) are carried by the other side's ripple.
- A merge is refused when it would put two clips over each other that no side had overlapping, either spoken lines or two clips on one music or sound lane. Renamed `@remote` ids are matched by origin, so two music splits that stack one bed are refused.
- A merge is also refused past 7200 s.
- `overwrote` lists only values actually replaced (volume, speaker, mix, or a recording or trim both sides changed), never a ripple.

**One transaction** (Sol, Astra, Opus, Fable, Grok): each of these runs in one immediate transaction: publish, live's move, the history stamp, `Takes.followLive`, and the stored `cloud_actions` reply. That covers `AgentEdits.action`, `applyOne`, `SyncApi.publish`, the generation seed and the marker repair. A projection failure now fails the request and leaves live where it was, so a retry lands.

**Production takes follow only what moved** (Opus): `followLive` projects only clips whose recording changed between the previous and new live version. There is no projection on read paths. Owner adoptions are logged in activity too (Sol).

**Restore and choose** (all):
- `restoreInput` is parsed once, so a retry compares equal.
- There is no fast-forward path: every restore is a new live version recorded under the restorer, keeping live's notes. A version not in live becomes a parent.
- Replace keeps that version's marker times.
- Restoring what already plays is `changed: false` (compared by content).
- `choose` replays a stored receipt, honours retirement and writes `cloud_choices`, so `/resolve {kind: 'choose'}` finds it. An episode with no live version is seeded as before.

**Adoption**:
- A seed failure on a ready episode is an error instead of a production-only fallback. The stale-pronunciations fixture now writes real WAV.
- Adoption with no live version uses the same batch contract: every `expectedTakeId` is checked first, all lines adopt in one transaction, and the reply is stored under the key.
- A retry is answered before any recording is registered again.
- The owner's `/adopt` (the app) lands on live when live exists, and the per-line guard still applies when the app sends its counter.

**Seeding**:
- `ensureLive` carries the caller's authority.
- The seed rechecks the take revision and readiness after registration, and archive state for agents.
- `prepare_sync_episode` requires a live writer.
- A fresh seed anchors its markers, so an immediate retake keeps ad breaks on their lines.

**Markers** (Grok, Neon, Sol): a merge settles markers against live, so markers live put by ripple follow their lines on the merged clips, and markers the arriving edit moved keep its times.

**Notes** (Sol, Neon; Argon for restore): a merge whose notes changed imports the arriving edit's heard history (`importBranchHistory`), so every anchored note names a revision the archive holds. One note edited on both sides is the arriving edit's, never two copies. A restore in merge mode merges that version's notes too.

**Legacy paths** (Sol):
- `/apply` and `/pending` keep the strict pre-DEV-44 conflict rule.
- Only device publications (and merge restores) use newer-wins.
- A legacy propose key is bound to its label and answers with a schema-valid message.
- `match_music_levels` stores its whole reply under the key.

**History** (Sol, Grok, Neon):
- `/retain` source archives are marked (`cloud_branch_state.retained`, migration v15) and never listed.
- Edits a merge carried show once, as the merge.
- Reads stamp nothing. Unstamped heads (a rollback to schema 14) are stamped `legacy` at startup, without projection.

**Other**:
- A stale publish that changes nothing is still merged, so the device's copy is in live and does not open Compare (Neon).
- The publish reply's `head` is where live ended up (Sol).
- An agent edit on an older base that would newly overlap lines is refused (`overlap_on_live`) (Opus).

## Not changed

- Render `isLive` when an identical render row is reused (Sol). It only says whether the audio matches live, and the audio is identical. This is left for a follow-up.
- The console's restore author (Grok): an owner restore is recorded as the owner. The console's device id names the browser, not a person.
- Before any deploy, check for episodes whose production takes differ from live (Opus). The startup stamp projects nothing, so nothing is changed, but the deploy checklist should list the differences.

## Tests added

- `studio/tests/live-merge.test.ts`:
  - a stale move against a live retake;
  - a stale trim of line 1 against a live retake of line 2;
  - a shared retake rippling once;
  - equal moves adding up;
  - a split carried by ripple;
  - two music splits refused;
  - the 7200 s cap.
- `service/live-episode.test.ts`:
  - restore and choose replay, the receipt and `/resolve`;
  - a failed projection rolling back with nothing recorded;
  - production-only takes surviving unrelated edits;
  - the headless batch contract and retry;
  - the owner's `/adopt` landing on live;
  - prepare refused for an auto-apply-off connection;
  - legacy key binding;
  - the rollback rehearsal (0.18 writes stamped `legacy` at startup, takes untouched);
  - History excluding merged tips and pins;
  - an identical stale publish reading as published;
  - an agent's stale overlap refused.
