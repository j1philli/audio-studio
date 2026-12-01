# Let Josh apply an episode update once, on either device

Josh found the right version. The visible action, “Use cloud locally,” only adopts it on that device. Give him an owner action that makes the reviewed mix current for the episode. Existing automatic sync already knows how to follow that decision.

## What one tap includes

Have the service plan the update across the episode’s complete version graph. Return the current head, selected tips, included steps, dependencies, alternatives and any decision Josh needs to make. Both devices should see the same plan even if one has loaded only the first page of history.

- **Jace 1:** Offer the eighth Grokbot version. Its snapshot already contains the preceding seven edits. Show “8 editing steps” in Details. Applying publishes one result and acknowledges the included steps together.
- **Jace 2:** v8c already includes Generated performances 27. Audition and apply that complete mix in one decision, without briefly publishing the raw generation. v8a and v8b are alternative attempts. Going forward, let the authenticated author explicitly identify the update and the attempts it replaces. For these legacy versions, labels, timestamps and author identity cannot prove replacement. Offer “Choose a mix,” with v8c first and its retakes identified. Let Josh select it and archive the other attempts in that decision. A generation with a null base establishes no editing ancestry. Show what replacing the current mix removes as well as what it adds.
- **Independent tips:** Keep each agent’s attribution. Combine compatible work against a verified common base only when the complete result preserves both sets of edits. Otherwise show “Review differences.” Never let one connection retire another’s proposal by declaring it superseded.

## Applying while Josh is editing

Settle pending sync and share the initiating device’s local edits first. Replan against the resulting head. Fast-forward if the selected snapshot descends from it. For divergence, use the existing common-ancestor logic and the field groups in `studio/sync-merge.ts`. Automatically merge only a validated, fully represented, conflict-free timeline and media manifest. Record both histories as parents. For overlapping choices, ambiguous ancestry or recording identity collisions, open Compare. For unrelated generation roots, offer an explicit “Use this whole mix on all devices” after comparing. Preserve the former mix in history.

## The review experience

Put a quiet banner below the episode title on Listen and Edit. Example copy: **“Grokbot has an update for Jace 2”** followed by “New name recordings and a quieter master.” Use **Apply all changes** for an unambiguous plan, **Choose a mix** for alternatives. A secondary **Listen** previews Current and Proposed at the same passage, starting at a changed line. Audition leaves notes and the saved listening position alone.

On success show “Applied to Jace 2 · Undo.” Undo publishes a new revision restoring the previous timeline, with an expected-head check. If someone has edited since, review the reversal against that work. Keep the decision and its undo in history. A clean Mac or iPhone follows on its next sync. A dirty offline device retains its edits and compares on reconnect. During playback say “Update ready when you pause.” Show missing download size per device, progress and retry. Verify cached audio by hash before swapping timelines. Preserve the review channel and resume anchor, clamping to the available timeline if necessary.

## Cloud versions

1. **Current on your devices** — “Name retakes and master level · Applied by Josh today at 3:16 PM.” Show this device’s actual state underneath, e.g. “Downloading recordings” or “Your offline edits need review.” Row action: **Listen**.
2. **Ready to review** — group by proposed update. Show author, time, audible differences and new recording count. Each row gets one decision button matching the banner. Expand to listen or inspect included steps.
3. **Earlier mixes** — collapse applied, replaced and undone attempts under their update. Row action: **Compare with current**. Put local backups under **Restore on this device**. Keep hashes and UUIDs in diagnostics.

## Protocol and rollout

In `service/sync-api.ts`, attach authenticated provenance to proposals, level matches and generation seeds. In `service/sync.ts`, store proposal metadata separately from immutable archives. Add owner-only apply with request key, expected head and plan revision binding the exact tips and choices Josh saw. Atomically validate, choose or publish the result, and record dispositions and a receipt. Retry returns that receipt. A stale plan refreshes before consent. Expose status and resulting version to the proposing connection. Wire the banner through `studio/members-autosync.contract` and Cloud versions through `studio/members-sync.contract` and `studio/app.contract`.

Give operation proposals and whole mixes one review entrance while preserving their separate approval semantics. Later, allow revocable, per-show and per-connection opt-in for verified bounded level edits using `service/approval.ts` checks against the exact current base. Retakes, replacements and conflicts require Josh’s decision.

## Build first

1. Pin fixture expectations for the eight-step chain, v8 restarts, missing ancestry, pagination and two agents.
2. Implement planning, atomic apply and Undo. Test simultaneous approvals, stale selections, unauthorized callers and lost replies.
3. Ship the banner, audition and device handoff. Test offline edits, overlapping changes, interrupted downloads and playback starting mid-download. Assert notes and resume position survive.
4. Replace the branch list with grouped updates and history. Test the legacy selection flow on phone and desktop.
