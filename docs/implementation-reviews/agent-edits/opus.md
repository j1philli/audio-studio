# Opus: agent edits that reach every device

**Recommendation:** the service decides and does the apply. One owner call, `apply`, merges the agent's newest work onto the published head and moves the head. Every device then follows through the fast-forward `sync-auto.ts` already does. Clients only show a banner, play a preview and offer Undo.

## 1. What "apply all pending" means

The service (`service/sync.ts`) computes the **pending tips**, so every device sees the same list. A pending tip is an agent-authored version that:
- isn't an ancestor of the head;
- has no descendant by the same agent;
- isn't `applied`, `dismissed` or `superseded` (in a new state table).

- **Chains** (the 8-step Jace 1 run): only the last step is a tip, and applying it applies all eight.
- **Restarts** (v8a, v8b, v8c): an agent's newest tip supersedes its older ones. v8a and v8b move to "Earlier attempts" (still playable). `propose_sync_edits` gets an optional `supersedes: [version]`.
- **Built on a new generation:** today this can't merge. `prepare` links a generation to `sync.generation:<ep>:<rev-1>` (`sync-api.ts` ~176), and revisions skip numbers (1, 14, 21, 27), so `base` is null. Link it to the newest earlier recorded generation instead. Then head vs. v8c share gen 14, and a retake is a clip-level `assetId` change (ids are `line@job`, `episode-project.ts:618`, so there's no collision).
- **Several agents:** "Apply all" merges each agent's tip in turn, oldest first.

## 2. If Josh edited after the agent's base

- **His edits are on the head:** the service runs `mergeTimeline(base, head, tip)` (`studio/sync-merge.ts`). No conflicts means a one-tap apply. With conflicts, the banner says "Overlaps your edits on 2 clips · Review" and opens Compare, relabelled "Keep yours / Keep Grokbot's".
- **His edits are unshared on this device:** Apply first flushes them with an autosync share, then sends the new `expectedHead`.
- **Also:** `autoSync` should try a clean three-way merge before it returns `conflict`, which fixes Mac↔phone conflicts with no overlap too.
- **Watch out:** a retake that changes length shifts every later clip. If Josh re-timed one of those clips, it conflicts. That's correct, but needs plain copy.

## 3. The banner

- **Where:** the top of the episode screen on every device, plus a dot on the episode's row in the list.
- **Copy:** **"Grokbot changed this episode"** / "Master 6 dB quieter · new takes for Kawz-uh-lek, Avacin +2 · 18 MB". Buttons: **Apply** (primary), **Listen**, **Details**. With several agents: "2 assistants changed this episode" and **Apply all**.
- **Listen:** starts at the playhead with a Now / With changes toggle, using the existing `sync-local`/`sync-remote` preview. It shows download progress.
- **On tap:** `apply`; this device fast-forwards, and the banner becomes "Applied · **Undo**" until the next edit or for 1 h. Applying never pauses playback. A device that's playing says "Loads when you pause" (the existing `waiting` action).
- **Undo:** publishes a new version with the previous head's snapshot, so the head only moves forward and every device follows normally. The tips go back to pending.
- **Other devices:** follow on the 30 s poll or when the app comes to the foreground. Notes are untouched.
- **Also offered:** **Discard** (`dismissed`, and the agent is told).

## 4. "Versions" screen face lift

1. **Current:** "Grokbot's name retakes · applied 3:16 PM by you on iPhone", then a status line: "This Mac is up to date" / "Sharing your edits…" / "iPhone and Mac both changed this · Compare".
2. **Waiting for you:** one card per agent (who, when, summary, size). Primary **Apply**; then Listen; overflow menu with Compare and Discard. "3 earlier attempts" folds out underneath.
3. **History:** Applied and Published rows only. Primary **Listen**; overflow menu with "Go back to this version" (same revert as Undo).
4. **New recordings not in use yet:** unapplied generations, shown as "New recordings (27)".
5. **Advanced** (collapsed): repair recordings, local restore points, resume a stuck share.

Remove "Your edit stays on this device until you share it". Never show hashes or UUIDs. The service returns `author: {kind: device|agent|server, name}`, with devices sending a `deviceName` on publish. Summaries come from the agent's operation list, or from a clip diff otherwise.

## 5. Service and protocol changes

- **`sync.ts`:** a `cloud_branch_state(version, episode, state, by, at, result)` table. `list()` adds `author`, `state`, `supersededBy`, `summary` and `newAudioBytes`.
- **`GET /v1/sync/episodes/:id/pending`:** returns `{head, groups:[{author, tip, attempts, summary, mergeable: fast-forward|clean|needs-choice, newAudioBytes}]}`.
- **`POST …/apply`:** takes `{device, requestKey, expectedHead, tips}`. Idempotent, like `cloud_choices`. It publishes the merged snapshot with `parents [head, ...tips]`, moves the head with the existing CAS, then marks tips `applied` and their siblings `superseded`. A stale head gets 409.
- **`POST …/undo` and `…/dismiss`:** idempotent the same way.
- **MCP** (`sync-api.ts` ~700-830): `list_sync_versions` returns `state` and `appliedAs`. Add `get_sync_proposal_status`. `propose_sync_edits` tells agents to build on the head (and drops the outdated "while native apps are closed" text).
- **Older `agentInbox` / `approval.ts`:** merge the surface, not the storage. Its proposals show as cards in "Waiting for you", and new MCP work uses branches only. Port its per-change Before/After to the branch cards, then retire MCP operation proposals. Keep the approval rules as the trust policy in §6.

## 6. Letting a trusted connection apply its own edits

Later, as an opt-in per connection and per show, using the `approval.ts` policy shape. Guardrails:
- only fast-forward or clean merges;
- only operation kinds the owner allowed (default: gain, master, duck, automation; no remove, split or retakes unless allowed);
- only deterministic checks count, never the model's own confidence;
- at most one auto-apply per 10 min per episode, with bursts combined;
- always shows the "Applied · Undo" banner;
- two Undos within 24 h turn it off.

## 7. Edge cases and tests

**Edge cases**
- **Large retake downloads:** ask before downloading more than 50 MB on cellular. Audio downloads before any locks are taken.
- **Playing when the update lands:** the device waits.
- **Device offline:** it catches up on reconnect and clean-merges or opens Compare.
- **Two agents:** applied in order; a conflict stops the run there.
- **An agent proposes during an apply:** it becomes the next pending tip.

**Tests** (fixtures only; `service/sync.test.ts`, `sync-api.test.ts`, `episode-autosync.test.ts`):
1. A chain of 8 gives one tip, and applying it puts all 8 operations on the head.
2. v8a/b/c: only v8c is pending.
3. Generations 1/14/27 have a merge base, and a retake merges cleanly over an owner gain edit.
4. An overlapping edit gives `needs-choice` and leaves the head unchanged.
5. `apply` handles a lost reply, a replay and a stale head.
6. Undo restores the old snapshot and the tips go back to pending.
7. Two agents are applied in order.
8. A second device fast-forwards, waits while playing, and auto-merges edits that don't overlap.
9. MCP shows `applied`.
10. No payload contains a device UUID.

## Build first (ranked)

1. **Fix generation ancestry in `prepare`,** and add the pending-tip computation and state table.
2. **Add the owner `apply` / `undo` endpoints** (service-side merge, head CAS, idempotent).
3. **Add the episode banner** (Apply all / Listen / Undo / Discard), with every device following through the existing fast-forward.
4. **Rebuild the Versions screen:** Current, Waiting for you, History, Advanced, with names and summaries.
5. **Add the clean three-way merge to autosync,** then MCP status, then opt-in trusted auto-apply.
