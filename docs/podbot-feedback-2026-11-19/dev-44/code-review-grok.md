# DEV-44 slice 1 code review (grok)

Commit `1d38836` only. Line numbers are from that commit. I read the commit with `git show` and executed `mergeOntoLive` from it. I did not run the service test suite.

Clip shifts add the way the retake-plus-trim fixture describes (line 2 at 7–10, line 3 at 11–15). Two hand moves of the same clip add (`5 + 3 + 1 = 9`). The same destination is not counted twice. The master-gain conflict is now unresolved, and arriving content wins. Overlap refusal, `/retain`, and `published` on a merged publish’s retry and `/resolve` match the tests. `/history` items did not gain fields, so the installed app’s strict parser still fits. Agent `author()` uses the credential, and restore/revert overwrite a caller-supplied `device`.

## Blocking

**Ad breaks land inside speech after a shift is added.** `mergeOntoLive` (`studio/sync-merge.ts:213-228`) rewrites clip starts to `base + live shift + tip shift`, then copies `merged.project` with only `segments` replaced. Markers stay at the pre-shift time.

Verified with the committed function. Base lines at 0–4, 5–9, 10–14 and an ad break at 9.5. Live retakes line 1 to 6s (ripple +2) and the break follows to 11.5. The tip trims line 2 by 1s and leaves the break at 9.5. Clips come out right: line 2 at 7–10, line 3 at 11–15. The break stays at 11.5, half a second into line 3.

`AgentEdits.assess` (`service/sync-edits.ts:320-322`) publishes that project. `MarkerAnchors.settle` (`service/marker-anchors.ts:104-107`) keeps any marker whose time differs from the merge base, so 11.5 is not pulled back into the gap. The same freeze happens when the tip never touched the marker: the merge keeps live’s 11.5, then the tip’s extra clip shift moves the lines and not the break.

Fix: after the clip shift, move each marker by the extra delta applied to the clip it sits on (pre-shift start versus `base + dl + dt`), then settle. Add this case beside the retake-plus-trim test.

## Should-fix

**The shifted timeline is not checked against the episode limit.** The 7200s check runs inside `mergeTimeline`, before the shift. A later sum is not checked, and `commit` only checks clip count. Verified: line 3 at 4010 on live and 3310 on the tip (base 10) comes out at 7310–7314 with no throw. Re-run the limit check on the shifted project and refuse, same as an overlap.

**A new passage does not take the other side’s ripple.** `sync-merge.ts:217` returns a clip that is missing from base, live, or the tip unchanged. Verified: live’s +2 ripple puts line 3 at 12–16, and a tip split placed at 16 (2s after the old line 3) stays at 16. It only touches, so the overlap check does not refuse, and the gap is gone. Shift a new clip by the ripple of the clip it was split from.

**`followLive` can fail while live still moves.** `SyncApi.onLive` (`service/sync-api.ts:129-136`) runs `Takes.followLive` after `publish` has committed, in its own transaction, and swallows every error. A throw or a crash in that window leaves `episode_lines` on the old takes while the timeline plays the new ones. `list_line_takes` and the next generation then disagree with what plays, until some later live move. Put the stamp and `followLive` in the same immediate transaction as the head move, and fail the edit if the projection fails.

**Live history lists snapshots that never played.** A device tip merged onto live is a parent of the merge, and `markApplied` sets its state to `applied`, but only the merge gets `live_at`. `liveHistory` (`service/sync-api.ts:933-937`) keeps every ancestor with state `applied`. The console then shows that tip as an “Earlier change” and offers Restore and Revert. Keep a row only when `live_at` is set (or it is the current live version).

**Headless adoption drops the guards.** With no live version, `adoptOnLive` (`service/sync-api.ts:779-781`) calls `takes.adopt` per line with `expectedAudioRevision` set to the current counter, and it ignores `expectedTakeId`. The per-line guard cannot trip, and a batch is not one transaction. Pass `expectedTakeId` through to the line’s current job, and commit the batch in one transaction. Also, every `replaceTake` failure is reported as `line_split` (`sync-api.ts:822-828`), including “beyond 2 hours” and “invalid audio bounds”. Map those to their own codes.

**Console attribution and a lost merge reply.** `POST /restore` (`sync-api.ts:1250-1258`) stores the body’s `device` as the author id and the session’s paired-device name as the author name. The console sends a `localStorage` UUID (`service/console.html:29`), so a restore is credited to the Mac’s name on an id that is not the Mac. Ignore the body device and use the session device. Separately, after a merged publish the installed app sets `base` to the tip and `head` to the merge. A lost reply then hits `settlePending` (`studio/sync-auto.ts:174`), which treats success as `base === head` and returns `waiting` even though `published` is true. The next cycle fast-forwards if the user has not edited. Slice 2 should treat `published` as saved. The server side of retry and `/resolve` is correct.

**Migration test is thinner than the plan.** `addLiveColumns` is re-runnable, and null adoption revisions are filled once. `stampLive` runs when history is read, not on startup, so until then `live_kind` stays null. `service/live-episode.test.ts` rolls `user_version` back to 14 and migrates again. It does not replay a publish, a choose, and an adoption on the schema-14 build. Add that rehearsal.

## Nit

The console says a row “replaced N newer changes” (`console.html:33`). `overwrote` is what the arriving edit replaced, which was already live.
