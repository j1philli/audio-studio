# DEV-44 slice 1 code review (Fable)

Commit `1d38836`, read with `git show` and run from an export of that commit (the working tree has slice 2 changes). "Tested" means I ran a probe test against the export; "read" means verified by reading only.

## Blocking

### 1. A stale ripple silently undoes a retake that is in live (tested)

`studio/sync-merge.ts` `mergeOntoLive`. The `performance and timing` group holds both content (`assetId`, `sourceStart`, `sourceEnd`, `text`) and place (`start`, `end`). When live changed a clip's content and the tip only moved it, the conflict goes to the tip, so the tip's old take comes back.

- Scenario: live adopts a 6 s take on line 2. A device still on the old base trims line 1 by 1 s and publishes.
- Result: line 2 plays the old 4 s take with the old text, and line 3 sits at 11 s, leaving a 3 s hole. Nothing is refused. `followLive` then sets the line back to the old take in production, so the adoption is gone everywhere.
- It breaks the function's own contract ("whichever side's content wins") and the existing test only covers the retake on the upstream line.
- Fix: in `mergeOntoLive`, merge content and place separately. Take the content from the side that changed it against base (tip only when both did), compute `start` from the shifts, and set `end` from the winning content's length. Add the test above in both directions.

### 2. Shift composition doubles a ripple both sides share, and drops equal independent ones (tested)

Same function, the `dl + dt` step.

- Doubled: live and tip both hold the same retake on line 1 (+2 s), and the tip also trims line 2 (−1 s). Line 3 lands at 13 s; it should be 11 s. No overlap, so it publishes with a 2 s gap.
- Dropped: the `mine.start === theirs.start` shortcut treats two independent moves of the same size as one move, so one of them is lost.
- Fix: derive each side's ripple from its content changes (the length delta of each changed upstream clip), and count a change both sides made identically once. Per-clip start differences cannot tell these cases apart.

## Should-fix

### 3. A retried fast-forward restore fails with `request_key_reused` (tested)

`service/sync-api.ts` `restore`. The fast-forward path stores the raw input as the action payload. On the retry live already is that version, so the call falls through to `AgentEdits.restore`, which compares the zod-parsed payload (different key order, `mode` defaulted) and throws.

- `choose` survives only because its object happens to match the parsed order.
- The fast-forward path also skips `restoreInput` validation and records no author for the restore.
- Fix: parse with `restoreInput` once in `SyncApi.restore`, use the parsed value as the payload on both paths, and look up the stored reply before picking a path.

### 4. `choose` no longer writes `cloud_choices` (tested)

- `/resolve` with `kind: 'choose'` answers `arrived: false, retired: true` for a choice that did land.
- A retry of a choice made before DEV-44 is not found in `cloud_actions`, runs again, and fails with `stale_head` instead of returning the first reply (read).
- A replace-mode restore publishes with `parents: []`, so the chosen device copy still reads `published: false, conflict: true` on a later retry or `/resolve` of its publish.
- Fix: check `cloud_choices` first, record the new choice there, and give a replace-mode restore of a version not in live that version as a parent.

### 5. The app's `/adopt` is undone by any live move (tested)

`service/http/owner-routes.ts:426` still calls `Takes.adopt`, which changes production only. The 0.18 app replaces the take locally, then calls `/adopt`, then publishes.

- If an agent edit lands between `/adopt` and the device's publish, `followLive` sets the line back to the old take. The publish normally restores it, but if that publish goes to Compare the adoption stays undone, and the extra `take_adoptions` rows make the app's next `/adopt` on that line fail until it refreshes.
- Fix: `followLive` should leave a line alone when its latest adoption is newer than the live version it is following from.

### 6. Two splits of one non-speech clip publish duplicated audio (tested)

Split ids are sequential (`nextId`), so both sides create the same new id. `both` keeps live's piece and the tip's renamed piece, while the original clip takes the tip's length.

- Music clip split at 12 s on live and 11 s on the tip: source 2–4 s plays twice, overlapping. Speech is caught by the overlap refusal; music and effects are not.
- Fix: refuse when both sides split the same clip (same `assetId` with overlapping source ranges among the new pieces), whatever the role.

### 7. `overwrote` reports ripples as overwrites (tested)

Every clip downstream of a ripple appears as `performance and timing` even when nothing was lost (see the existing test expecting `['2', '3']`). History and agents will read it as lost work. List a clip only when live's content or hand move was actually replaced.

### 8. `onLive` swallows `followLive` errors without logging (read)

`service/sync-api.ts` `onLive`. A failed projection leaves production playing a different take than live, with no trace. Log it at warn.

## Nits

- **Non-writer seeding (tested):** a connection with automatic apply off can still seed live through `prepare_sync_episode`, since `prepareGeneration` publishes whenever there is no head. Decide whether seeding counts as changing live; if it does, call `assertLiveWriter` there.
- **Production-only fallback (read):** `adoptOnLive` with no live version ignores `expectedTakeId` and is not all-or-nothing for a batch, though the error text says "Nothing was adopted".
- **Legacy prepare (read):** an agent's `prepare` on an episode whose generation was recorded before DEV-44 returns early with `liveVersion` set to a generation that is not live.
- **`action` atomicity (read):** `run()` and the `cloud_actions` insert are not one transaction. A crash between them is covered for propose (the legacy lookup) but adopt and restore replay as "unchanged" rather than the first reply.
- **Duration (read):** after a negative composed shift, `duration` keeps the longer pre-shift value.

## Checked and fine

- `/retain` never lands; a merged publish, its retry and `/resolve` say published (existing test).
- Two devices making the identical change: the second reads published (tested).
- Renders only report `isLive`; they move nothing.
- Migration v15 only adds columns and fills NULLs, so it re-runs after a rollback to 14.
- Resource scope on restore and revert checks both the episode and the version, and both tools carry the archive gate.
- The console uses `textContent` for history rows and a fresh request key per click.

## Missing tests

- Findings 1, 2 and 6 as merge unit tests.
- A retry of the fast-forward restore, and `/resolve` after `choose`.
- `/adopt` followed by a live move before the device publishes.
- Markers and review notes through `mergeOntoLive` at the service level (only the pure merge is covered).
