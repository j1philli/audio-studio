# Fable: agent edits and the Versions screen

## Position

Agent work should stay a proposal, but a *first-class* one: the service knows which proposals wait for Josh,
"Apply" is one owner call that moves the published head, and every device follows through the automatic sync
that already exists. No device-side "adopt, then share" for the common case.

Three facts from the code shape this:

- `fastForward` (`studio/sync-auto.ts:163`) takes any new head when the device has no unshared edit. It never
  checks ancestry. So once the head moves, the Mac and the iPhone both follow, each downloading audio first,
  each keeping its own notes and a restore point. Apply only has to move the head.
- Every version is a complete snapshot. Applying the tip of a chain applies the whole chain.
- New generations have no ancestry. `prepare` (`service/sync-api.ts:174`) only links revision N to N−1, and
  revisions skip (14 → 21 → 27), so `base` is null. v8c therefore shares no ancestor with the head and Compare
  says "No unambiguous shared base". Speech clip ids are stable line ids (`studio/episode-project.ts:626`), so a
  real ancestor would let retakes merge with Josh's level edits.

## 1. What "apply all pending" means

Decided service-side, so both devices and the agent see one answer.

- Pending change set = per agent connection, per episode, its **newest tip** that is not applied, dismissed or
  undone. One card per agent.
- Chain (Jace 1): the tip includes all 8 steps. The card says "8 updates"; Apply takes all of them.
- Restarts (v8a/b/c): older tips from the same connection that are not ancestors of the newest become
  **superseded** automatically. Add an optional `supersedes` to `propose_sync_edits` so an agent can say it
  exactly; the default rule covers today's data. Superseded attempts fold into "Earlier attempts".
- Built on a new generation: the generation is part of the change set ("includes 6 re-recorded lines"), never
  its own row. Apply publishes the agent's tip; the bare generation is not applied alone.

Inferring state from the graph alone is not enough (an undo would make a branch look pending again), so store
it: a `cloud_proposals` table with status pending / applied / superseded / dismissed / undone.

## 2. Josh edited after the agent's base

Order on tap: the device first runs one sync cycle so its own edits are published. Then:

- Head is an ancestor of the tip, or the head is an untouched server generation (nothing of Josh's to lose):
  move the head. This is every case in the brief.
- Otherwise run the existing three-way merge (`studio/sync-merge.ts`) through the existing Compare path. Zero
  conflicts: apply the merge without asking and say "Kept your edits too". Real conflicts: open Compare showing
  only those decisions. Keep one merge implementation (the client's); do not write a second one in the service.

## 3. Banner

Where: top of the episode screen on every device, plus a dot on the episode in the show list. Today the only
hint is a subtitle on a menu row (`app.contract:1260`).

```
Grokbot changed this episode · today 3:16 PM
Master level −6 dB · 6 lines re-recorded · 8 updates
[ Listen ]  [ Apply ]                          Not now
```

- The second line is computed from the diff against the current version, not the agent's label. The label is
  shown as "Grokbot's note" inside the detail.
- Listen: A/B "Current" and "With Grokbot's changes", with the existing jump-to-each-change rows. It shows the
  download size first when there is new audio ("Downloads 14 MB").
- Apply: pauses playback on this device, calls the service, then "Applied Grokbot's changes · Undo".
- Other devices: "Updated with Grokbot's changes". If something is playing: "Update ready · applies when you
  pause" (today `waiting` is silent).
- Undo: the service republishes the previous version on top of the current one (history only moves forward, so
  every device follows the same way) and marks the proposal undone. If Josh has edited since, Undo is replaced
  by "Restore the version before Grokbot's changes" in Versions.
- Not now: hides the banner until the agent sends something newer. The card stays in Versions.

## 4. Versions screen

Rename "Cloud & offline edits" to **Versions**. Sections, top to bottom:

1. **Status**, one line: "Up to date on all your devices" / "Sharing your edits…" / "Offline · edits are saved
   here".
2. **Waiting for you**: one card per agent, same content and buttons as the banner, plus "Show the 8 updates"
   and "Dismiss".
3. **Current version**: "Your edit · Mac · today 10:04" or "Original recording".
4. **History**, grouped by day. Each row: who (You on iPhone, You on Mac, Grokbot, New recording), when, one
   line of what changed. Tapping a row opens Listen with a single "Restore this version" action. Device restore
   points appear here as "Before Grokbot's changes". "3 earlier attempts by Grokbot" is one collapsed row.
5. **Problems** (collapsed, only shown when relevant): repair recordings, resume or discard a stuck share.

Never shown: hashes, device UUIDs, "branch", "retained", "published", "adopt", "head". Device names need a
small addition: devices send a name with their publication.

## 5. Service and protocol changes

- `service/sync.ts`: `cloud_proposals` (version, episode, author, status, supersededBy, appliedAs, previousHead,
  operations). `list()` returns `author {kind, name}` and `status`. New `apply` (choose + status updates in one
  immediate transaction, with `expectedHead` and a request key like `cloud_choices`), `undo`, `dismiss`.
- `service/sync-api.ts`: add `apply|undo|dismiss|pending` to the route at line 527. `proposeEdits` (267)
  records the proposal, auto-supersedes, and stores its operations. `prepare` (174) links a generation to the
  latest earlier registered generation, not only N−1.
- MCP: `list_sync_versions` gains `status`, so the agent learns applied / dismissed / superseded and bases its
  next step on the head. Owner-only `apply_sync_branch`. Update the `propose_sync_edits` description.
- `studio/sync-auto.ts` and `members-autosync.contract`: the reply carries the pending summary; the restore
  point is labelled with the author; `waiting` because of playback is surfaced.

Old proposal system: merge, in one direction. Branches become the only transport. `approval.ts` stays as the
policy layer and reads the stored operations of a branch (`proposeEdits` already builds a `proposalPlan`).
Until then, show both kinds in the same "Waiting for you" list. Do this after the banner ships.

## 6. Automatic apply for a trusted connection

Yes, later, as a per-connection switch only the owner can set (a separate `apply` scope). Guardrails:

- Only when no merge is needed and no device has unshared edits.
- Levels-only first, reusing the `structural-level-v1` check. New audio, removals and timing always wait.
- Always leaves a restore point and a banner: "Grokbot applied changes 2 h ago · Undo".
- An Undo turns automatic apply off for that episode until Josh turns it back on.

## 7. Edge cases and tests

- Retake audio: apply is instant on the service; each device keeps playing its current version until its own
  download finishes. Show the size; ask before a large download on cellular.
- Offline device with edits: returns, merges without asking when nothing overlaps, otherwise Compare.
- Two agents: two cards. "Apply all" applies the first, then merges the second.
- New proposal lands mid-apply: `expectedHead` plus an explicit version; the banner returns with "1 more update".
- Notes on re-recorded lines stay (they follow the line). The listening position should follow the line too,
  not the second count.

Fixture tests: `service/sync.test.ts` for a chain of 8 (one pending, 8 steps); v8a/b/c (newest pending, two
superseded); apply by moving the head; a third-arrival race; replay with the same key; undo; dismissed never
resurfaces; an agent token cannot apply. `service/episode-autosync.test.ts` for two devices: one applies, the
other follows with notes intact, waits while playing, labels its restore point. `studio/sync.test.contract`:
banner copy, and no rendered text on Versions matching a hash or UUID.

## Build first

1. Service: `cloud_proposals`, pending per agent with supersession, owner `apply` / `undo` / `dismiss`, author
   names in the list.
2. Banner with Listen and Apply on the episode screen, both devices, plus the "applies when you pause" notice.
3. Versions screen rewrite (sections above, no ids).
4. Generation ancestry fix in `prepare`, then merge-without-asking when nothing overlaps.
5. Status back to the agent through MCP; fold the old proposal inbox into the same list.
