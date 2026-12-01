# Resolution: agent edits land like a collaborator's (2026-11-23)

Council: Fable, Astra, Grok, Neon and Opus (see the files next to this one). All five agreed on the mechanism.
Josh then set the default himself:

> "something needs to prompt me or changes need to take effect with good history support so that any little thing
> I don't like can be reverted. its like an agent in a figma file says things are done and I go look and the changes
> are there, I expect a seamless co creating experience"

So the council's "trusted auto-apply, later" becomes the default for Josh's own agent connections. A one-tap prompt
remains only for what can't land on its own.

## Decisions

1. **The service applies agent edits as they arrive.** `propose_sync_edits` and `match_music_levels` from a
   connection with "Apply edits automatically" (on by default for new and existing connections; a switch on the
   connection) move the published head:
   - If the edit is built on the head, the head moves to it (fast-forward).
   - If the head moved since the agent's base (Josh edited, or another agent did), the service three-way merges with
     `mergeTimeline` (`studio/sync-merge.ts`, shared code). A clean result is published with parents `[head, tip]`.
   - If the edits overlap, the edit stays waiting and the episode shows "Grokbot's change overlaps yours · Review",
     which opens Compare relabelled "Keep yours / Keep Grokbot's".
   - Every device follows through the existing automatic fast-forward (`studio/sync-auto.ts`). A device that's
     playing waits until it pauses.
2. **Generation ancestry is fixed** (all five found this). `prepare` links a new generation to the newest earlier
   recorded generation, not `audioRevision - 1`, which usually doesn't exist (revisions run 1, 14, 21, 27). Without
   this, a retake branch shares no base with the head and can never merge.
3. **Restarts don't stack.** Versions are full snapshots and merging applies "set" values, so applying v8c after v8b
   gives v8c's values, not a double change. Older attempts that were never applied are marked "replaced" in history.
4. **History is the safety net.**
   - Each applied agent edit arrives as one undoable step named by its author and label, e.g.
     "Grokbot · Name retakes and master −6 dB", replacing today's generic "Update from another device".
   - Undo or ⌘Z reverts it, and automatic sync shares the revert, so every device follows.
   - Versions → History has a **Revert** on each change: an inverse three-way merge of just that change onto the
     current version. A clean result applies at once; an overlap opens Compare.
5. **A quiet notice, not an approval gate.** After an agent's edit reaches a device, the episode shows
   "Grokbot updated this episode · Name retakes and master −6 dB · Undo · What changed" until the next edit.
   When playing: "Grokbot's changes load when you pause."
6. **The Cloud versions screen is renamed "Versions" and rebuilt:**
   - **Current:** who made the current version and when, and this device's state ("Up to date", "Sharing your
     edits…", "Downloading new recordings · 18 MB").
   - **Needs you:** only overlaps, and legacy waiting edits, with one-tap **Apply all**.
   - **History:** every change, newest first, named by person or agent and time, with Listen (before/after) and
     Revert.
   - **Advanced:** collapsed; repair, local restore points.
   - No hashes or device UUIDs anywhere; names come from agent connections and paired devices.
7. **Agents are told.** MCP replies and `list_sync_versions` report `applied`, `waiting` (overlap) or `reverted`,
   and the tool descriptions say edits apply immediately and the owner can revert.
8. **Grokbot's edits already waiting** (Jace 1's eight-step chain, Jace 2's v8a/b/c) show under "Needs you" with
   **Apply all**, since Josh hasn't heard them yet; applying v8c covers v8a and v8b.

## Build order

1. Service: generation ancestry fix; per-branch state table (applied / waiting / replaced / reverted, author);
   automatic apply on propose with server-side merge; owner `apply` (for waiting edits) and `revert`, both
   retry-safe with an expected head; MCP status. Fixture tests: the eight-step chain, the v8a/b/c restarts on new
   generations, a clean merge over an owner edit, an overlap that waits, revert, a lost reply, two agents.
2. App: the author-named undo step and notice; "Needs you" banner with Apply all; Versions screen rebuild; Revert.
3. Deploy (with Josh's go), install on the Mac and iPhone, then verify on the Jace 2 fixture.
