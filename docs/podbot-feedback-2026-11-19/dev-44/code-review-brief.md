# DEV-44 slice 1 code review brief

You are reviewing **commit `1d38836`** on branch `one-live-episode-2026-12-06`, in the worktree `/Users/joshpa8c/.t3/worktrees/audio-studio/one-live-episode-2026-1-d939d870eee6f70f`.

- Review that commit only: `git show 1d38836` or `git diff 658a0b6 1d38836`.
- The author is building slice 2 (the app code in `studio/`) in the same worktree while you review. Files in the working tree may change under you, so read slice 1 code with `git show 1d38836:<path>`.

**What was asked.** Josh said: "If you edit something in audio studio it should just be what the file is now. No version this version that. One like anyone can edit with history of the changes."

- The agreed plan is `docs/podbot-feedback-2026-11-19/dev-44/PLAN.md` § "Agreed plan".
- Josh's four decisions:
  1. On the same item, the newer edit wins, and clip moves add together.
  2. A connection with auto-apply off is refused instead of left waiting.
  3. Agents may revert and restore.
  4. A device's first share onto an existing cloud episode keeps Compare.
- Slice 1 covers the server, the web console History, and the master-gain merge fix. Slice 2 (Mac and iPhone) follows.

**What slice 1 does** (see the commit message):
- Every server write moves live and is stamped in `cloud_branch_state` `live_*` (migration v15).
- Agent edits are replayed on live (`SyncApi.landOperations`).
- Device stale publishes merge through `studio/sync-merge.ts` `mergeOntoLive` (via `AgentEdits.assess`/`applyOne`).
- Adoption lands on live via `SyncApi.adoptOnLive`, and `Takes.followLive` projects it back to `episode_lines`.
- `restore_episode_version` and `revert_sync_change` are open to agents.
- New routes: `/live` and `/restore`. The console History panel is in `service/console.html`.
- Installed 0.18 apps still parse `/history` strictly and Compare before sending, so slice 2 is needed for devices.

**Focus:**
1. **Correctness of `mergeOntoLive`:**
   - shift composition (base + live shift + tip shift);
   - the new-overlap refusal;
   - split-id collisions;
   - markers and anchors;
   - review notes (`landReview`).
2. **Anything that still changes what plays without moving live, or that moves live when it shouldn't.** Check:
   - `/retain`, `/prepare`, generations, `followMarkers`, `backfillMarkers`;
   - legacy `/apply`;
   - `choose` as restore;
   - renders.
3. **Retry safety.** `AgentEdits.action` replies under requestKey for propose, adopt and restore, including:
   - the fast-forward restore path in `SyncApi.restore`;
   - legacy keys from before DEV-44;
   - `published` on retry and on `/resolve`.
4. **Take authority:**
   - `adoptOnLive`: the media registration, the batch semantics, and the `ensureLive` fallback;
   - `Takes.followLive` (`take_adoptions.revision`, events, activity);
   - the per-line guard in `Takes.adopt`;
   - transactions, including whether `followLive` runs inside or outside other transactions;
   - double ripple.
5. **Installed 0.18 app compatibility** with this server: `studio/sync-auto.ts`, `studio/sync-client.ts`, and `service/agent-edits-app.test.ts`.
6. **Security and scope:**
   - `assertLiveWriter`;
   - author spoofing (`author()`, the `device` argument);
   - the archive gate on the new tools;
   - resource scope on `restore`/`revert`;
   - the console's `device` handling.
7. **Migration v15** (re-run after `--schema 14` rollback, backfill) and the **tests**: what's missing or weak.

**Rules:**
- Review only. Do NOT edit any file except your own review file. No commits, no pushes.
- No network calls to Fish, OpenAI, xAI, audio.j1philli.gg or Coolify. Never read or print keys or `.env` files.
- You may run tests. Use `/Users/joshpa8c/Documents/Dev/audio-studio/.tools/bun/bun-darwin-aarch64/bun test ./service/<file>.test.ts`; the `./` matters, and the PATH bun is too old.

**Output:**
- Be concrete: give the file:line or function, the failure scenario, and the fix.
- Tag each finding **blocking**, **should-fix** or **nit**.
- Prefer findings you verified by reading the code or running a test, and say which ones you verified.
- Keep it under about 1000 words.

Write your review to `docs/podbot-feedback-2026-11-19/dev-44/code-review-<your name>.md`, then reply with its path and your top findings.
