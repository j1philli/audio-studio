# Archive and delete prune the episode from every device

**Date:** 2026-12-11. **Branch:** `archive-prunes-devices` (from main cf94efa). **Plan v2:** revised after Astra's and Fable's plan reviews and Josh's answers.

## Why

Josh archived Teferi 3 on his iPhone. That evening the Mac launched straight into it, because it was the Mac's last open episode. His words: "I expect archiving to prune the episode from devices."

This replaces DEV-43's rule "Archive is organizational. Nothing is deleted, moved, pruned" (`docs/podbot-feedback-2026-11-19/dev-43/PLAN.md:122`) for the apps. The service still keeps everything.

Investigation: Astra's and Fable's reports (2026-12-11). Confirmed in code and in the Mac's data:
- Launch reopens the device's own current document. Nothing checks `archived`.
- A remote archive reaches the Mac by the library pull. Nothing then moves off an open episode.
- No local path reads `archived`.

## Josh's decisions (2026-12-11)

1. **Open episode archived elsewhere:** if an open episode is archived on another device, share its unshared edits, then close it at once. Open something else and say why.
2. **What goes:** everything the episode keeps on the device. Opening it from Archived downloads it again.
3. **Deletes too:** a deleted episode is pruned from every device by the same path. In Josh's words: "deleted should be deleted everywhere", including unshared edits.
4. **One PR:** both phases (close and delist, then reclaim bytes) ship together.
5. **Adopt cloud:** "those local edits should be synced to service, even if adopt cloud is chosen."

## Rules

**Target.** An episode is a target when:
- the paired service's last library marks it archived, or lists it in `deleted`;
- and this device holds any local state for it.

Nothing is inferred from an episode missing from the library: the app may be pointed at another service.

**Archived: share first.** An archived copy is delisted only when the service holds all of its work. Each channel is tested by its own rule (Fable H1), not by `shared == fingerprint`, which a fast-forward can set without uploading (Astra C1):
- **Timeline:** `base != null`, `pending == null`, and `documentPrint(doc) === sharedDocument`, the fast-forward rule (`sync-auto.ts:280`). Recheck it against a fresh `GET /v1/sync/episodes/<id>`: `head` must equal `base` or descend from it.
- **Notes:** `!review.pending` and `pendingCount(review) === 0` (`workspace.ts:258,274`).
- **No unresolved comparison:** no `sync-compare-*` with open choices and no `mergeParents`.

Undo and redo history since the last publish that nets to the same timeline is not shared. This matches fast-forward today.

If the copy has unshared work:
- **Open episode:** autosync shares it as usual. The tidy runs again from `afterAutoSync` and after `notesSynced`.
- **Saved copy:** it is shared in the background by a new path. It runs the same prepare and publish as autosync, on the saved document and its review rows (`studio.db` keys notes by source). It neither opens nor changes the document, and the tidy runs again when it lands.
- **Conflict (the service moved on):** nothing is adopted automatically. The copy is kept, its Archived row says "On this device · needs a choice", and it is pruned after the person opens it, chooses and shares.

**Deleted: no proof.** The copy goes, unshared edits included. Only bytes another retained episode still uses are kept.

**Adopt cloud keeps local work on the service (decision 5).**
- The timeline already does: adopting imports the cloud history into the local document and keeps every local state (`sync-history.ts:113-120`). The next share uploads them as history.
- Notes don't: adopt-cloud takes the cloud's review (`sources-sync.ts:492`). Change it to keep local-only notes, merged with the cloud's as `adopt-merge` does, so they are shared too.
- Once that share lands, a restore point holds nothing the service lacks. Restore points then go with the copy.
- Test: after adopt-cloud and a share, the service's version holds the pre-adoption states and notes.

**Opened on purpose.**
- Opening from the Archived list or search passes `fromArchived` to `openProduction` and `activateRoute`. That call sets a per-window keep-open mark in the same step.
- Without it, both refuse an archived or deleted source, so a stale route can never reopen one (no close → reopen → close loop).
- The mark is cleared when the person leaves the episode or an open fails. It never applies to a deleted episode.
- The mark lives in memory, so a data-module restart loses it, and the next tidy then closes the episode. That is acceptable.
- Leaving the episode (`locationOpened`) triggers a tidy, so it is pruned as soon as it is not current.

**Launch.**
- `bootstrap`, `restorePlace` and `hydrateRoute` wait for the first tidy.
- The first tidy uses the cached library. If the current document is a target, it is closed (see "Close" below) before any restore, and launch lands on the Library with the notice.
- A stale cache that the first pull corrects closes the episode the same way.

## Close (the open episode is a target)

This is the same move `deleteCloudEpisode` makes, done as one guarded step:
1. Flush the view's pending writes first: the comment draft's 500 ms save (`members-mark.contract:42-53`) and the listening place. Stop playback.
2. Supersede any in-flight activation (`observeActivation` with a newer intent).
3. Under the project and review gates, recheck the target and its proof (archived only), then activate the sample in its place. Afterwards the document is a saved copy, and phase 1 delists it.
4. In the view, `afterTidied` sets `nav` to the Library first, then refreshes `project`, `workspace`, `navigation` and `production`, and shows one of:
   - "Teferi 3 was archived on another device, so it was removed from this Mac. Open it from Archived to listen again."
   - "Teferi 3 was deleted on another device, so it was removed from this Mac."

## Phase 1: delist (fast, under gates, no network)

For each target that passes its rule, in one `studio.db` transaction plus the file removals listed here:
- **Library:** drop the `library.sessions` row.
- **Review:** delete the `review_meta`, `review_notes` and `review_receipts` rows for the source.
- **Sync:** delete the `sync_state` row and its legacy `sync-<hash>.json` file (`storedSync` falls back to it, `sync-client.ts:151-155`).
- **Per-episode state:** delete the rows and files listed under "Per-episode state" below.
- **Ledger:** write a reclaim ledger for phase 2, before anything that names a recording goes. It lives outside what the reference scan reads (see Phase 2).

Use snapshot, then I/O, then `commitIf`. No network or `native.later` inside a gate (STATE-ARCHITECTURE). Invalidate the in-memory stores (`store-events`). A second tidy that arrives meanwhile joins the running one (`singleFlight`).

**Per-episode state.** Each module is checked during implementation and marked here as keep or remove:
- `quality-*`, `proposals-*`, `transcription-current-*`, `transcription-binding-*`, `transcription-group-*`
- `sync-fork-*`, `sync-compare-*`, `sync-recompare-*`, `sync-audition-*`, `sync-edits-*`
- `provider-work-*`, `provider-task-*`, `provider-again-*`
- `assistant-*`, `assistant-requests-*`, `assistant-draft-*`
- `approval-*`, `passage-controls-*`, `pronunciation-*`, `cast-merge-*`
- the `listening.json` entry, `note-verdicts.json` entries, `handoff.json` if it names the source

Show-level files (`approval-show-*`, music, voice) stay.

## Phase 2: reclaim bytes (background, resumable)

**Ledger.**
- Format: `prune-ledger.json`, a file the reference scan skips by name (as it skips `takes.json`, `retention.ts:16-17`).
- Each entry: source, kind (archived or deleted), recording `src`, `hash`, `bytes`, and the take job ids.
- Recordings come from every state of the pruned document, from its takes shard (alternates included) and from its restore points.
- It survives restarts. An entry leaves the ledger only when its file is gone or proven still in use.

**Delete the episode's own sync files by name.**
- Its `sync-branch-*` copies (the versions its sync row and comparisons named) and its `sync-backup-*` restore points.
- Their names are read before phase 1 drops the row, and kept in the ledger. Otherwise the 7-day sweep keeps them, they keep naming the recordings, and nothing frees them (Fable H3, Astra H6).
- A branch copy that another episode's sync state names is kept. None should, but the check is cheap.

**Sweep.** One sweep covers all ledger entries. It runs after phase 1 and at most every 10 minutes after.
- **Outside gates:** read the ledger, run the retention reference scan once (`retentionPlan` machinery) and, for archived entries, verify each recording.
- **Archived verification:**
  - Local `syncHash` must equal the ledger hash.
  - The service must confirm it holds the media. This needs a new read: `GET /v1/sync/media/<hash>/verify`, which checks the stored bytes' hash, not only the size (Astra C2).
  - Use `base`'s media, not `head`'s: the local copy equals `base` (Fable H3).
  - Offline, or a failed check: keep the file and try again on a later sweep.
- **Deleted entries:** need no service check.
- **Under the project and review gates, held briefly:**
  - Recheck `syncWrittenSince(scanStart)`.
  - Recheck that no open or download is in flight (a module-level in-flight set fed by `downloadAudioFiles` and `openPublishedEpisode`).
  - Recheck that the target is not current.
  - Then remove the unreferenced files.
- **What else goes:** each removed recording's `normalized/<name>`, through a new native op `cacheRemove {paths}`. Mixes and exports stay under their global budgets: they are not per source (`AudioCache.swift`).
- **Takes:** delete the shard (`changeCache(…, source)` with no entries) unless an entry has `pending` (a retake in flight); then keep the shard and retry. Derive the `take-asset-*` names from the shard's assets before deleting it.
- **Bounded per turn:** hash and scan yield, using the existing reference-scan stepping.
- **Gate holds:** a gate is held only for the recheck and the unlinks, budgeted at under 200 ms. The staging rehearsal measures it.

## Other entry points take the same path

- `deleteCloudEpisode` (delete on this device) and `deleteShow` run phase 1 and add to the ledger, instead of only removing the session file.
- `setEpisodeArchived` on this device then runs a tidy. Archiving the open episode closes it, as delete does.

## Service changes (need a deploy)

- `/v1/library` gains `deleted: string[]`, every tombstone id, uncapped. Tombstones are permanent; `released` lists cancelled job ids (`production.ts:685-697`). This is done, with a test.
- `GET /v1/sync/media/<hash>/verify` is owner-only. It rehashes the stored blob and returns `{present, bytes, hash}`.

## App changes

- `pullLibrary` and `refreshProduction` keep `deletedIds`, scoped to the service that sent them. `sameCloudLibrary` compares it.
- New module `episode-prune.ts`:
  - `pruneTargets`
  - `tidyEpisodes`: proof, close, phase 1
  - `sweepReclaim`: phase 2
  - `shareSavedCopy`
- `sources-sync.ts`: `adopt-cloud` keeps local-only notes.
- Archived list copy: "On this device · needs a choice" and "Sharing before removal…". The Archived footer and the delete dialog's wording also need updating (`app.contract:641,656`).

## Tests

**Bun (Exact-faithful fake storage, gate watchdog):**
- Targets:
  - archived and deleted copies, current or saved
  - a missing row is never a target
  - another service's `deleted` is ignored
- Proof:
  - each channel failing alone: timeline, notes, pending, comparison, no `base`
  - a fast-forwarded copy with unsent notes is kept
- Saved-copy share: unshared, then shared, then delisted.
- Conflict: kept, row says "needs a choice".
- Deleted with unshared edits: pruned.
- Close: the draft is flushed, an in-flight activation is superseded, a stale route can't reopen it, and an open from Archived stays open across a pull.
- Phase 1 interleaving: an edit or a note during the tidy wins, and the tidy retries.
- Phase 2:
  - a recording another episode uses is kept
  - hash mismatch, verify refused or offline: kept
  - crash between phases: the ledger finishes it
  - branch copies and restore points removed by name
  - takes shard with a pending retake: kept
  - a download in flight: kept
- Adopt-cloud: local-only notes survive, and the service version holds the pre-adoption states.
- Budgets: per-turn check on a long episode; gate holds under 200 ms.

**Service:** `/v1/library` `deleted` (done); media verify (corrupt blob refused).

**Native contracts:**
- launch with an archived current episode lands on the Library
- a remote archive of the open episode closes it with the notice
- an open from Archived survives a pull
- delete on another device closes it

**Staging rehearsal (a copy of the Mac's real data):**
- With Teferi 3 archived: delisted, and its recordings freed after the sweep, with the gate-hold measurement.
- Opening it from Archived downloads it again and plays.

## Rollout

1. **Service:** `deleted` and media verify (deploy, Josh's go).
2. **App:** Mac and iPhone install (Josh's go).

An app on an older service prunes archived episodes only, and keeps their recordings until the service can verify them.

## As built (2026-12-11, after the Astra and Fable code reviews)

Where the build differs from the plan above:
- **No new service endpoint.** The sweep confirms a recording with the existing owner-only `POST /v1/sync/audio/<hash>/repair`. It rehashes the stored blob (`blobIntact`) and answers `ready` with its bytes. The only service change is `deleted` in `/v1/library`.
- **Ledger.** `prune_ledger` is created with `CREATE TABLE IF NOT EXISTS` on first use, with no `user_version` bump, so an older build still opens `studio.db` after a rollback. The recording scan doesn't read the table.
- **Normalized audio.** The data module removes each removed recording's `normalized/` file itself: the name is `sha256("normalized-v2:" + src)` (`AudioEngine.normalizedName`), so no native op is needed.
- **Base media.** The sweep reads the base version's media (from the cached branch copy, or fetched) into the ledger before that copy goes. An episode whose media can't be read yet keeps its files for a later sweep.
- **Delete on this device.** `deleteCloudEpisode` and `deleteShow` hand cloud copies to the ledger instead of removing the file at once. Notes and sync state go with the next tidy, once the service lists the episode in `deleted`.
- **Keep-open.** The mark is view state, not a data-module mark. `archivedOpen` is set by any open the person asks for: the Archived list, a Library search row, an episode row, a job's or a receipt's Open (`markChosen` in `chooseEpisode` and `openEpisode`). It is passed to `tidyEpisodes` and cleared once the episode was open and the person leaves it.

Fixed after the code reviews:
- **Adopt cloud uploads the local states.** After an adoption, `mergeParents` names the adopted version. Autosync's "already the cloud's edit" shortcut used to mark that as shared, so the local states it kept in history never reached the service. `publicationOwed` now sends that publication (test: `sync-corrections.test.ts`, "archive prune: after Adopt cloud"). Until it is sent, the archived copy counts as unshared. A copy the service refused to merge, or one that conflicts, waits for a Compare (`choice`) instead of retrying every cycle.
- **Adopt cloud keeps every undelivered note.** A note written here and never sent, edited here since sent, or deleted here since sent replaces the cloud's copy, along with this device's receipts. The notes channel then delivers it.
- **Resuming a delist.** The ledger record keeps the saved copy's file signature. A delist resumes without proof only while the copy is not back: not open, no notes, and no saved copy other than the one it found. Otherwise the copy is proved again. A resume keeps the record's `base` and `media` and only adds missing entries. A takes shard already in the ledger no longer counts as a local copy.
- **Gates.** The delist takes the episode's sync gate, then the project and review gates. The saved-copy row is removed under the project gate, and so is the legacy `sync-<hash>.json`. The session signature is taken before the document is read. The sweep re-checks, under the gates, whether an episode is back before scanning and removing each of its files.
- **Back during the sweep.** An archived copy that is back waits in the ledger. It leaves the ledger once it is no longer archived. A copy's sync state alone doesn't count as back, since a cycle in flight can write it back. Only archived entries are checked this way, so a deleted episode's files always go.
- **Recordings.** A recording more than one episode names keeps the strictest check: archived, then a cached take, then deleted. A recording is also kept while the files of an archived copy still waiting (its media unread) name it. Takes shards are read one by one, and one that vanished doesn't skip the rest. The shards are read again under the gates just before removal.
- **Closing.** Closing checks under the project gate that the episode is still the open one. If the person opened another meanwhile, that one stays.
- **Retries.** A tidy that was put off (a comment or an edit saving) runs again each second until it runs. A failed tidy retries every 30 s, the same as one waiting on a share. `pruneKey` lists archived and deleted separately, so an archived episode deleted later is tidied again. Production, navigation, project and workspace refresh only when something was pruned or closed. The launch fallback is 10 s.

Still open:
- Unsent notes on an archived episode with no saved copy count as `choice` forever: `shareArchived` needs a document to stage them.
- If the service's copy of a recording is corrupt, the repair call marks it not ready. Nothing then re-uploads the good local copy, so the recording stays here and the sweep retries every 10 minutes.
- No measured bound on the gate hold of the final `validateRetentionScan` (Teferi 3 in the staging rehearsal), and the ledger is read whole rather than in pages.
- A failed open from Archived leaves the mark set until the next open. That only exempts that episode's routes from the Library redirect.
- A comment typed in the instant between the tidy's guard and the close still loses its draft.
- **Not built yet:**
  - the copy for the delete dialog;
  - an Archived-row "needs a choice" status (the tidy counts `choice`, but the row doesn't say it yet);
  - `passage-controls-*` and `transcription-group-*`/`-binding-*` files: they are keyed by ids, not the source, and are left (small, no recordings).

Fixed after the code reviews:
- **Adopt cloud uploads the local states.** After an adoption, `mergeParents` names the adopted version. Autosync's "already the cloud's edit" shortcut used to mark that as shared, so the local states it kept in history never reached the service. `publicationOwed` now sends that publication (test: `sync-corrections.test.ts`, "archive prune: after Adopt cloud"). Until it is sent, the archived copy counts as unshared. A copy the service refused to merge, or one that conflicts, waits for a Compare (`choice`) instead of retrying every cycle.
- **Adopt cloud keeps every undelivered note.** A note written here and never sent, edited here since sent, or deleted here since sent replaces the cloud's copy, along with this device's receipts. The notes channel then delivers it.
- **Resuming a delist.** The ledger record keeps the saved copy's file signature. A delist resumes without proof only while the copy is not back: not open, no notes, and no saved copy other than the one it found. Otherwise the copy is proved again. A resume keeps the record's `base` and `media` and only adds missing entries. A takes shard already in the ledger no longer counts as a local copy.
- **Gates.** The delist takes the episode's sync gate, then the project and review gates. The saved-copy row is removed under the project gate, and so is the legacy `sync-<hash>.json`. The session signature is taken before the document is read. The sweep re-checks, under the gates, whether an episode is back before scanning and removing each of its files.
- **Back during the sweep.** An archived copy that is back waits in the ledger. It leaves the ledger once it is no longer archived. A copy's sync state alone doesn't count as back, since a cycle in flight can write it back. Only archived entries are checked this way, so a deleted episode's files always go.
- **Recordings.** A recording more than one episode names keeps the strictest check: archived, then a cached take, then deleted. A recording is also kept while the files of an archived copy still waiting (its media unread) name it. Takes shards are read one by one, and one that vanished doesn't skip the rest. The shards are read again under the gates just before removal.
- **Closing.** Closing checks under the project gate that the episode is still the open one. If the person opened another meanwhile, that one stays.
- **Retries.** A tidy that was put off (a comment or an edit saving) runs again each second until it runs. A failed tidy retries every 30 s, the same as one waiting on a share. `pruneKey` lists archived and deleted separately, so an archived episode deleted later is tidied again. Production, navigation, project and workspace refresh only when something was pruned or closed. The launch fallback is 10 s.

Still open:
- Unsent notes on an archived episode with no saved copy count as `choice` forever: `shareArchived` needs a document to stage them.
- If the service's copy of a recording is corrupt, the repair call marks it not ready. Nothing then re-uploads the good local copy, so the recording stays here and the sweep retries every 10 minutes.
- No measured bound on the gate hold of the final `validateRetentionScan` (Teferi 3 in the staging rehearsal), and the ledger is read whole rather than in pages.
- A failed open from Archived leaves the mark set until the next open. That only exempts that episode's routes from the Library redirect.
- A comment typed in the instant between the tidy's guard and the close still loses its draft.
- **Not built yet:**
  - the native contract tests and the staging rehearsal;
  - the copy for the delete dialog;
  - an Archived-row "needs a choice" status (the tidy counts `choice`, but the row doesn't say it yet);
  - `passage-controls-*` and `transcription-group-*`/`-binding-*` files: they are keyed by ids, not the source, and are left (small, no recordings).


## Rehearsed (2026-12-12)

**Native, Mac and iOS simulator.** `ARCHIVE=1 SYNC=1 sh tools/long-open-repro.sh .tools/long-open/jace3.json macos|ios archive-prune` (`studio/tools/archive-prune.repro.contract`) passes on both, with the real Jace 3 manifest (74 lines). The stand-in service (`studio/tools/long-open-fixture.ts`) now deletes, lists `deleted`, answers the repair check and the episode draft, and serves the line recordings it handed out by hash. The repro covers this sequence:
1. Autosync shares the open episode.
2. Archiving it closes it, the Library says why, and the app lands on the Library.
3. The sweep a minute later confirms all 74 recordings with the service and finishes.
4. Opening it from Archived downloads it again, and it stays open.
5. A relaunch closes it at launch.
6. After an unarchive, a new device opens it and deletes it, and it closes.

**Real Mac data.** The data module ran over an APFS clone of the Mac's data with no network: fetch was stubbed, and the service's repair answer was simulated from the cached branch copies. The library was marked with its service, as the first pull by this build does. The script is in the session scratchpad (`rehearse-prune.ts`). Results:
- The 3 archived saved copies left: Jace 2, Teferi 1 and Teferi 3. All of their work was on the service.
- The open Strixhaven 1 stayed.
- The sweep removed 305 recordings, 874 MB, plus their normalized copies: 3.60 GB went to 2.19 GB, and the ledger ended empty.
- A second tidy and later sweeps found nothing.

**Turn budget.** Each turn's CPU was counted as Exact counts it (a turn ends at every host call), in Bun with the JIT off, where Hermes costs about 1.8×:
- The tidy computed a long episode's print (`documentPrint`, 32–39 ms) twice in one turn, which made turns of 46–58 ms. It now computes it once, in a turn of its own (`printOf`), the same cost autosync pays each cycle. The worst tidy turn is now 35–44 ms.
- The sweep's worst turn is 18–25 ms, in the existing branch-copy check.
- The check held under the gates before removal (`validateRetentionScan`) takes 7–9 ms.
