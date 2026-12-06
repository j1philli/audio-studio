# DEV-44: one live episode (plan)

**Status:** draft for plan review, Dec 6 2026. Branch `one-live-episode-2026-12-06`, from `main` 7aa7907. Live is MCP 0.18.0, deploy-30, schema 14; origin/main is 7aa7907, checked Dec 6.
**Approval:** Josh via Pod Bot, Dec 6 ~1 PM America/Edmonton: "This shit should not be possible. If you edit something in audio studio it should just be what the file is now. No version this version that. One like anyone can edit with history of the changes. Get dev to fix that."
This approves planning, and later building on this branch with tests. It does not approve a merge, a deploy or an app install.

## 1. How it works today

An episode has **two separate states**:

1. **Production** (server SQL). `episode_lines` maps each line to the take job it uses. `audioRevision` (`episode_audio_revisions`) is a counter, and only `Takes.adopt` bumps it (`service/takes.ts:722`). It's an optimistic lock on take choices. It's also the identity of "generations": `server-sync:generation:<audioRevision>`.
2. **Cloud versions** (`service/sync.ts`).
   - These are immutable full snapshots (timeline document, notes, media) in `cloud_versions`.
   - One `cloud_heads` row per episode is the **published head**. The apps open it: `studio/sync-auto.ts` fast-forwards a device with no unshared edits to it. `render_episode_mix` and `create_episode_context` default to it.
   - `CloudVersions.publish` moves the head only when `mayPublish && head === base`. Anything else is **retained beside it**.

**What moves the head today:**
- A device publish whose base is the head.
- An agent edit from a connection with "Apply edits automatically" (`AgentEdits.propose` → `applyOne`), as a fast-forward or a clean server merge.
- Owner `choose`, `apply` and `revert`.
- The server's marker follow-up and backfill.
- The first generation, but only when an **owner** prepares and there is no head (`sync-api.ts:378`).

**What creates a version that is not the head.** Each of these is a place where agent and app edits split:

| # | Path | Why it isn't live |
|---|---|---|
| A | `adopt_line_take` (MCP) | It changes `episode_lines` and `audioRevision` only. The timeline head is untouched. |
| B | `prepare_sync_episode` / `POST …/prepare` | A later generation is published with `mayPublish=false`. When the head is an ancestor of the generation (a plain fast-forward), `prepare` returns the generation as the version to build on and moves nothing (`sync-api.ts:305`). Otherwise it publishes a rebased branch, also with `mayPublish=false`. |
| C | `render_episode_mix {versionId}` | Renders any branch, with no sign that it isn't what the apps open. |
| D | `propose_sync_edits` / `match_music_levels` from an **owner** MCP client | `principal` is null, so `propose(…, false)` and the edit always waits. |
| E | Agent connection with autoApply off, or an overlapping edit | It waits under "Needs you". |
| F | Device publish on a stale base (offline edits, two devices) | It's retained as a conflict branch, and the device shows Compare. |
| G | `create_edit_proposal` | It goes to the app's proposal mailbox for the owner to accept. |
| H | No-op promote | `propose_sync_edits` refuses `no_change`, and there is no agent promote tool. |

### Worked example: Teferi Part 2 (`19bfd0c4`), as read from live on Dec 6 (read-only)

- `911cf70d` is "Generated performances 1" (30:46.06, ad breaks at 10:45.02 and 20:36.89). It was the head and had never been edited.
- Pod Bot adopted 17 retakes with `adopt_line_take`, which took `audioRevision` from 0 to 17. Path A: the head didn't change.
- `prepare_sync_episode` published `97e3f17d`, "Generated performances 18" (30:34.98, ad breaks at 10:42.98 and 20:33.63, base `911cf70d`), with `mayPublish=false`.
  - The head was its parent, so `prepare` returned `97e3f17d` as the version to build on (path B). Nothing moved.
- Pod Bot rendered `versionId=97e3f17d` (render `60c96bf1`, path C). The apps kept opening `911cf70d`.
- Pod Bot had nothing to edit, so `propose_sync_edits` would refuse (path H).
- **Side-step, Dec 6 12:17 MT:** Josh approved in this thread, so the head was moved with the existing owner tool `choose_sync_branch` (`expectedHead` `911cf70d`).
  - Backup: `/data/backups/dev44-t2-promote-before-2026-12-06T19-17-01-836Z.sqlite`.
  - T2 is now at `97e3f17d`, and `911cf70d` stays in its history.
  - **This plan does not touch T2 again.** The migration only adds a log row for it.

## 2. The model: one live episode

**The file is the episode's live version.**
- The live version is today's `cloud_heads` row, named `liveVersion` in replies (`head` stays as an alias).
- Versions stay immutable snapshots, but they become **history entries, not alternatives**.

**The invariant:** every write that changes an episode's timeline moves live in the same SQLite transaction. Nothing on the service creates a version that isn't live. The one exception is the first-join case in §5.

**One writer function:** `LiveEpisode.commit(episode, {base, snapshot | build(project), author, label, kind})` in a new `service/live-episode.ts`.
- **The I/O happens outside the transaction.** Load the live version and do the merge. Then commit only if live is unchanged, in an `.immediate()` transaction (the STATE-ARCHITECTURE pattern), and retry up to 3 times.
- **base == live:** a fast-forward.
- **base != live:** a three-way `mergeTimeline(base, live, tip)` (`studio/sync-merge.ts`, the merge agents have used since Nov 23).
  - Overlaps resolve to the **arriving edit, per conflicting item** (`choices` = `remote` for each), so nothing waits.
  - What it overwrote is recorded as `overwrote: [{clip, what, previousAuthor}]`.
- The result is published with parents `[live, tip]`, then live moves and a row is appended to the new `episode_live_log`: `seq`, `episode`, `version`, `previous`, `kind`, author, `label`, `summary`, `overwrote`, `created`.

**Each path, after the change:**

| Path | After |
|---|---|
| Device `POST …/publish` (apps) | Through `commit`. The reply's `published: true` means "your edit is in live", with `head` = live. See §4 for why this keeps 0.18.0 apps correct. |
| `propose_sync_edits`, `match_music_levels` | Through `commit` for every credential: owner MCP or agent, autoApply on or off. `state` is always `applied`. The reply adds `liveVersion` and `overwrote`. `baseVersion` becomes optional (default: live). |
| `adopt_line_take` (MCP) | One transaction: update `episode_lines` and the adoption log, then commit a live edit that puts the take on that line's clip. That's `rebaseGeneration`'s one-line retake semantics: what follows ripples and markers follow their lines. Returns `liveVersion`. |
| App `POST /v1/episodes/:id/adopt` | Production bookkeeping only, as today. The app already put the take in its own timeline, and its next publish carries it into live through `commit`. The revision guard becomes **per line**: refuse only if *that line's* take changed since the app read it, using a new `take_adoptions.revision`. |
| Generation | The first one becomes live as soon as the episode is `ready_for_review`, on the first `prepare` by anyone (owner, agent or app). `prepare` stops publishing later generation and rebase branches (adoption is now the live edit). It returns live, and keeps the marker backfill as a live commit. |
| Marker follow-up and backfill | Already move the head; they go through `commit` so they're logged. |
| `choose_sync_branch` (owner) | Becomes **restore**: a *new* live version on top of live with that version's content. Live never jumps back to an old id, so history stays linear and devices only fast-forward. |
| `create_edit_proposal` | Deprecated (the description says to use `propose_sync_edits`). It keeps working for one release so installed apps' mailbox flow isn't broken mid-review. |
| Render | Defaults to live. `versionId` stays for listening to history. The reply and `get_render` add `liveVersion` and `isLive` (false once live moves on). A render never changes live. |
| Revert (exists) | Through `commit`. Opened to agents at `propose` scope within SEC-7 scope, like any edit. The DEV-43 archive gate applies. |

**`audioRevision`: dropped as a concept.**
- It was a second "version" of the episode: take choices that live outside the timeline. That's how T2 split.
- After this change, take choice is part of the live timeline, and the only version is `liveVersion`.
- The number stays for one release as a **deprecated, read-only counter**, because installed 0.18.0 apps read it from the take list and send `expectedAudioRevision` to `/adopt`.
- MCP `adopt_line_take.expectedAudioRevision` becomes optional and is ignored, with a `deprecations` note. The optional guard is the new `expectedTakeId`: the take the line had when you read it.
- A generation's identity becomes a hash of its line→take map, not the counter.
- The counter is removed once the apps are updated.

## 3. Migration (schema 15): nothing lost, nothing rewritten

- **v15 is additive:** the `episode_live_log` table and a nullable `take_adoptions.revision`. 0.18.0 ignores both.
- **No episode's live content changes.**
  - Each episode gets one `migrated` log row for its current live version.
  - Every version stays: all of `cloud_versions`, `cloud_branch_state` and `cloud_choices`.
- **Versions not in live** (`!isAncestor(v, live)`) are classed **aside**: newer generations, rebase branches, device conflict branches, and waiting, dismissed or replaced edits.
  - `get_episode` and `list_episodes` gain `asideVersions` (a count) and `liveVersion`.
  - History lists them under "Not in live", each with **Bring into live**: `restore` in `replace` or `merge` mode.
- **An episode in T2's Dec 6 morning state** (live is the parent of a newer unpublished generation) **is left as is.**
  - Its newer version shows as aside with "Bring into live". Promoting it automatically would change what Josh hears without him.
  - T2 itself is already promoted (§1) and gets only its log row.
- **Legacy waiting agent edits stay waiting** (installed apps' "Needs you" and `apply_sync_edits` still work). New edits never wait.
- **`agent_connections.auto_apply` is ignored, not dropped,** so a rollback restores it. The migration report counts connections that had it off.
- **Rehearsal:** run v15 on a copy of the live database (the staging recipe). It prints, per episode, live, aside count and waiting count, and checks that every `cloud_heads` row is unchanged.

## 4. History UI and compatibility

**Server (slice 1):**
- `GET /v1/sync/episodes/:id/history` keeps its shape and adds `liveLog`: newest first, with who, when, label, summary and `overwrote`.
- New owner route `POST …/restore` with `{device, requestKey, version, mode: replace|merge, expectedLive}`.
- The history reply and `/v1/library` carry `liveEditing: true`.

**Web console (slice 1):** each row of the Episodes section gets **History**:
- The live log: who, when, label.
- **Listen**: an MP3 of that version through the free, cached render.
- **Revert this change**.
- **Restore this version**.
- A "Not in live" `<details>` with **Bring into live**.

**Installed Mac and iPhone 0.18.0, with the new server: no install needed for the fix.**
- They already have a Versions screen: Current, History with Revert, Earlier branches, Needs you, local restore points. They also follow the head with author-named undo steps.
- A stale-base publish is now merged on the server, and the reply says `published: true` with `version` = theirs and `head` = merged. `publishOnce` sets `base` to their version, so the next `syncOnce` sees `head != base` with no local change and fast-forwards to the merged live (`sync-auto.ts:143`). There's no Compare.
- Restores and agent edits arrive as ordinary fast-forwards.
- "Apply edits automatically" stays visible on old apps but no longer does anything. That's documented, and the new apps remove it.
- **Must test:** the app's own sync client against the new server for a stale publish, an adopt, a restore and a revert (`tools/native_sync_fixture.ts` style).

**New apps (slice 2, 0.19.0, needs Josh's install go):**
- Versions is renamed **History**.
- **Restore** on each entry.
- **Not in live** with Bring into live.
- An overwrite notice: "Pod Bot changed line 12 after your edit · Undo".
- The autoApply switch is removed.
- `/adopt` without a revision.
- **New apps with an old server:** no `liveEditing` flag, so they keep today's screens and behaviour.

## 5. MCP: what Pod Bot sees (0.19.0)

| Tool | Change |
|---|---|
| `propose_sync_edits` | Always lands on live. `baseVersion` is optional (default live). The reply adds `liveVersion` and `overwrote`. `state` is `applied`, never `waiting`, for new edits. |
| `match_music_levels` | Same. `versionId` is optional (default live). |
| `adopt_line_take` | Lands on live at once. `expectedAudioRevision` is optional and deprecated. New optional `expectedTakeId`. The reply adds `liveVersion`. |
| `prepare_sync_episode` | Deprecated but kept. It returns `version` = live, makes the first generation live, and repairs markers on live. It creates no side branches. |
| `render_episode_mix` / `get_render` | Default live. Adds `liveVersion` and `isLive`. |
| `list_sync_versions` | Adds `liveVersion`, `aside` per item, and the live log entries. A new alias, `get_episode_history`, has the same input. |
| `get_episode`, `list_episodes` | Add `liveVersion`, `liveUpdatedAt`, `liveUpdatedBy` and `asideVersions`. |
| **New** `restore_episode_version` `{episodeId, version, mode?: "replace" \| "merge", requestKey, expectedLiveVersion?}` | Owner and agents at `propose` scope. Makes a past or aside version live as a new history entry. This is the "promote" Pod Bot lacked, and it's never a no-op refusal: an identical result returns `changed: false`. |
| `revert_sync_change` | Opened to agents at `propose` scope. |
| `choose_sync_branch` | Owner-only. A deprecated alias of `restore_episode_version` in `replace` mode. |
| `apply_sync_edits`, `list_pending_sync_edits`, `dismiss_sync_edits` | Owner-only, and only for legacy waiting edits. Deprecated. |
| `publish_sync_archive` | Owner-only, through `commit` like devices. |
| `create_edit_proposal` | Deprecated (above). |
| Unchanged | `get_sync_version`, `get_sync_review_note`, `create_episode_context`, `list_line_takes`, `request_line_retake`, takes and provider tools, and the archive tools. |

**The default:** an agent edit is the live episode as soon as the call returns.

## 6. Conflicts

- **One serializer.** Every live move is a version-checked `.immediate()` transaction on the server. There are no locks across awaits.
- **Different clips or fields:** they merge cleanly, as today's agent merges do.
- **The same clip or field:** the **last arrival wins**, per conflicting item.
  - The overwritten values are in history (the previous live), and one tap restores or reverts them.
  - The arriving writer gets `overwrote`. The overwritten author sees it in the live log, and new apps show a notice.
- **An offline device:** it publishes on its old base, and the three-way merge applies only what it changed since that base.
  - Its edits win only where it touched the same item as a newer edit. That's visible and revertible.
  - **First join (no shared base):** a local session first shared onto an existing cloud episode keeps today's Compare. It's rare, it's owner-only, and replacing live wholesale from an unrelated copy is the one case "last wins" is too blunt for.
- **Playback:** a device that's playing waits to fast-forward until it pauses (unchanged).
- **Agent jobs in flight:**
  - Retakes make audio, not edits. Adopting is the edit.
  - `match_music_levels` measures, then commits against its base with the merge.
  - A render stays pinned to the version it was asked for, and says `isLive`.
- **Two adoptions on one line:** the last one wins. The previous take is in `take_adoptions`, and any succeeded take can be re-adopted.
- **Archive (DEV-43):** it still refuses agent writes, including the new `restore` and `revert` for agents.

## 7. Version, tests, risks, deploy

**Versions:** MCP **0.19.0**, schema **15**.

**Tests:** these are `bun test ./service/…`, with mocked providers only.
- `live-episode.test.ts`: fast-forward, a merge where the arriving edit wins with `overwrote`, an overlap that never waits, commit-if-unchanged retries, and that every path in §2 moves live.
- **The T2 regression:** adopt 17 takes, then `prepare` and render. Live has them, `isLive` is true, and the apps' fast-forward gets them.
- Owner MCP proposals apply. An autoApply-off connection applies.
- `restore` replace and merge, idempotent, and `expectedLiveVersion`.
- Revert by an agent.
- The migration on a fixture with aside, waiting and conflict branches: no `cloud_heads` change, and the counts.
- A rollback sequence: migrate 15 → open with 0.18 code → 15.
- **The installed app client against the new server:** a stale publish ends in a fast-forward with no Compare, `/adopt` with a stale revision on another line succeeds, and `/adopt` on the same line conflicts.
- MCP registry and description snapshots.
- Archive-gate inventory for `restore_episode_version` (refused for agents when archived).
- `staging-budget` stays green.

**Risks:**
1. **Last-arrival-wins overwrites someone's edit.** Mitigation: per-item merge, not per-document; history, `overwrote` and Revert. **This is Josh's call** (it's what he asked for).
2. **A merge bug moves live wrongly.** Mitigation: reuse `mergeTimeline` (in production since Nov 23), fixture tests on Jace and Teferi-sized data, and the staging rehearsal on real data.
3. **Old apps read `published: true` differently.** Mitigation: the app-client compatibility test above, and a rehearsal on a spare simulator (staging recipe).
4. **Server CPU:** every stale device publish now merges a document of up to 3 MB. Mitigation: measure in the rehearsal. The merge runs outside the transaction.
5. **Retiring autoApply-off and owner-MCP waiting removes a review gate someone may rely on.** The migration reports any connection that had it off.

**Deploy (each step needs Josh's go):**
1. Merge to `main`.
2. Deploy server slice 1 by hand from the worktree, as deploy-28 was (`ship.sh` bundles the main checkout):
   - check that held credits and running jobs are idle, and the disk;
   - `tools/coolify_bundle.py`;
   - a Docker rehearsal on a copy of live data, including a rollback rehearsal to the deploy-30 image with `--schema 14`;
   - the pre-deploy SQLite backup;
   - `tools/deploy_coolify.py` to Coolify app `audio-studio-trial`;
   - `smoke-0.19.js`, read-only and without Fish.
3. **Rollback:** `rollback.py --dockerfile .tools/rollback/deploy-30.Dockerfile --schema 14`.
   - 0.18.0 reads `cloud_heads` as live, and versions made by 0.19 are ordinary versions. The live log and the new column are ignored. Nothing is lost.
   - Today's behaviour returns: prepare doesn't promote, and owner-MCP edits wait.
4. Separately, later: build and install the Mac and iPhone apps for slice 2.

**Size:**
- **Slice 1 (server and web console):** about 1.5–2.5k lines with tests, 2–3 days. It fixes the split on its own; no install.
- **Slice 2 (apps):** about 1k lines of contract and TS plus native tests, 1–2 days, then an install.

**Decisions for Josh to confirm:**
1. The last arrival wins on the same item.
2. "Apply edits automatically" is retired.
3. Agents may revert and restore.
4. The first-join Compare exception.
