# Apply the newest agent tip by moving the published head

Devices already follow the published head (`studio/sync-auto.ts`). Agent work never becomes that head: `proposeEdits` retains a branch with `mayPublish: false` (`service/sync-api.ts`), and auto-sync ignores retained branches. Josh’s one tap is an owner publication of one service-chosen tip.

Keep the operation inbox (`agentInbox`, `members-approval.contract`, `service/approval.ts`) for small verified level edits on the open project. A Grokbot stroke is a whole snapshot, often with new recordings, and stays out of those clip limits and auto-accept.

## What “apply all” means

`CloudVersions.offers()` in `service/sync.ts` decides. Clients only render the list.

A version is a tip when no later version names it as `base`. Tips that are the head, or ancestors of the head via `parents`, are already in what Josh is hearing.

A chain collapses to its tip. Jace 1’s eight Grokbot steps are one offer: the newest snapshot already contains the earlier steps. Apply publishes that snapshot.

A restart is a newer tip by the same agent with a different base. It covers that agent’s older tips. Jace 2’s offer is v8c only: it sits on the newer generation (“Generated performances 27”, base null). v8a and v8b stay “Earlier attempts” until Apply marks them superseded. Labels are not parsed. Two tips that share a base both stay offers; nothing applies them together.

A new generation is not its own offer when an agent tip is based on it. Applying v8c publishes the retakes and the edits as one snapshot. A generation with no agent child is “New recordings, not in use”, with its own “Use these recordings”.

## If this device also changed

Compare the local document print with the head, using `studio/sync-merge.ts`.

No local edits: Apply calls owner `choose` with `expectedHead` set to the current head. The existing fast-forward then adopts that head. Notes stay on their own channel.

Edits that do not overlap: the banner says both will be kept. The tap publishes a new version whose `base` is the head and whose `parents` include the tip (`publish` moves the head when `mayPublish` and `head === base`).

Any overlap: there is no Apply. The action is “Review both”, the current compare, worded “Keep yours / Keep Grokbot’s / Keep both”. Saving publishes that mix so the other device follows.

## Banner

On Listen, in the same slot as “Verified edit waiting” (`studio/app.contract` around the home banner), and once at the top of Versions.

“Grokbot updated Jace 2 · 3:16 PM.”
“Master −6 dB and name retakes. Includes 8 steps.”
“New recordings · 48 MB” when the tip’s media hashes differ from the head.

Listen uses the existing cloud audition and leaves the episode as it is. Apply is disabled while audio is playing (“Pause to apply”). It downloads missing audio, moves the head, then fast-forwards. A failed download leaves this document unchanged.

Undo is the history step fast-forward already commits (`commit` in `sync-auto.ts`; label it “Grokbot’s update”) plus the restore point. The next auto-sync publishes that restored mix, because the head still matches this device’s base, and the other device follows. The tip is then an ancestor and stays out of the offer. “Use this instead” brings an earlier attempt back.

Offline, the offer stays visible and Apply is disabled. On reconnect, a stale `expectedHead` fails and the banner refreshes. A device that already applied elsewhere clears the banner on the next poll and fast-forwards.

## Versions

Rename “Cloud & offline edits” and the menu item to “Versions”. One primary action per row. No hashes and no device UUIDs. Agent names come from `agent_connections.label`. Owner devices use a `cloud_devices` name (“This Mac”, “iPhone”). The server is “Recordings”.

1. What you’re hearing — the head, or “Your latest edits are still saving”, or “This device and the cloud both changed · Review both”.
2. Waiting — the same cards as the banner. Chain steps open inside the card.
3. Earlier attempts — closed. “Use this instead” says it replaces the newer update.
4. New recordings — generations no offer is based on.
5. On this device — restore points. “Go back to this” replaces “Restore edit and notes locally”.

Auto-sync already shares, so “Share this edit” and repair leave this screen.

## Protocol

Add `cloud_dispositions(episode, version, state, at)` with state `superseded` only. “Already in what you’re hearing” stays derived from the head, so a later choice can uncover a tip. Add owner-only `apply` beside `choose_sync_branch` (`service/sync-api.ts`, about line 797): the same compare-and-swap, and on success it marks covered older tips by that agent superseded. Agents never call it.

`list_sync_versions` gains `offers[]` (`version`, `author`, `label`, `created`, `steps[]`, `newAudioBytes`, `parallel`) and a `disposition` on each item. The agent reads that list, then bases its next edit on the head.

## Trusted auto-apply, later

Default off, one owner toggle per connection. A device that has the flag, no local edits, and a sole offer whose base is the current head may call `apply` itself. The snapshot must not add speech recordings. New generations, retakes, and a second open offer always wait for the tap. `proposeEdits` stays unpublished: the service cannot see an offline edit. Undo is the same head rewind.

## Edges and fixtures

Two agents produce two cards. Applying one leaves the other. Playback leaves the document unchanged. A stale `expectedHead` keeps both branches. Fixtures cover a chain, a restart on a null-base generation, a same-base fork, a clean merge, an overlap, undo republishing the previous mix, and the new-audio byte count. A contract test checks the Listen banner and that a row subtitle is a name and a time.

## Build first

1. `offers()` and owner `apply`, publishing the tip and superseding covered restarts.
2. Listen banner: Listen, one Apply, pause and download guards, Undo through the existing history step.
3. Versions face lift: five sections, plain actions, no UUIDs.
4. Clean local edits publish a merge; overlaps open compare and publish the result.
5. `disposition` on `list_sync_versions`, so the agent stops stacking on a finished branch. Trusted auto-apply waits.
