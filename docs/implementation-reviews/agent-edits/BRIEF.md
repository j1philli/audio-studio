# Council brief: how agent edits reach Josh's devices, and the Cloud versions screen

You are one of five reviewers (Fable, Astra, Grok, Neon, Opus) asked to recommend the right approach.
Work independently. Read code; do not change any code. Write your recommendation to
`docs/implementation-reviews/agent-edits/<your-name>.md` (lowercase: fable, astra, grok, neon, opus), at most ~1000 words.

## Hard rules
- Read-only except your one markdown file. No builds that take `/tmp/audio-studio-mac.lock`, no native runs.
- No network calls to the live service (audio.j1philli.gg), Fish Audio, OpenAI or xAI. No renders. No git commits.

## The product
Audio Studio: an audio-drama editor (Exact app in `studio/`, Bun service in `service/`). Josh (the owner) reviews
episodes on his iPhone and continues on his Mac. Edits, notes and listening position sync between his devices.
MCP agents (e.g. "Grokbot", an agent connection with scopes generate+propose+read) edit episodes through the service.

## What went wrong (real, 2026-11-23)
Josh: "an mcp agent made changes to an episode but i don't see it reflected on my desktop app. i seem to have found
the branch ... in the cloud version menu, how do i inherit that? shouldn't everything be syncing?"

Live branch list for Jace 2 (newest first; PUB = the published head):
```
114d8bdafb base fdd8df4dc6 Grokbot  11-23 15:16 J2 v8c names: master -6 dB, name retakes (Kawz-uh-lek, Avacin, ...)
fdd8df4dc6 base (none)     server   11-23 15:15 Generated performances 27
7e6e47ef21 base (none)     server   11-23 15:15 Generated performances 21
bd25f7dade base f9447d5f89 Grokbot  11-23 10:05 J2 v8b names: master -6 dB, name retakes (...)
f9447d5f89 base (none)     server   PUB 11-23 10:04 Generated performances 14
2e1e7689b3 base 13beb937da Grokbot  11-22 12:17 J2 v8a: master -6 dB headroom
13beb937da base (none)     server   11-22 12:17 Generated performances 1
```
Another episode (Jace 1) has a chain of 8 Grokbot branches, each based on the previous one
("Music: in-points...", "Music levels...", "Duck hold emulation...", "Headroom...", "V7 native duck...", "V7 level auto...",
"V7: native duck + level auto...", "V7 ... closing theme trimmed"), all retained, head still "Generated performances 5".
So: agent work arrives as (a) chains where each step builds on the last, and (b) restarts (v8a/v8b/v8c) where a new
attempt supersedes earlier siblings, sometimes on top of a *new unpublished generation* (retakes = new audio, base null).

## Josh's direction (verbatim)
"banner + one tap to apply is a good start. the cloud versions section also needs an intuative face lift. grok bot does
big wide strokes of changes so the one tap apply needs to be for all pending changes i think."
Earlier: "I'd expect to be able to start a review on my phone, then sit at my mac and continue that review with things
like notes synced, play position and what not available where I left it." He wants a great UX and plain language.

## How it works today (start here)
- `service/sync.ts`: immutable cloud versions, `cloud_heads` (one published head per episode), `publish(value, mayPublish)`
  moves the head only when mayPublish and head === base; `choose` (owner) sets the head with expectedHead.
- `service/sync-api.ts`: `prepare` (server publishes a generation as a version; only becomes head when none exists),
  `proposeEdits` (agents: always retained, never head), `matchMusicLevels`, MCP tools `propose_sync_edits`,
  `publish_sync_archive`, `choose_sync_branch` (~lines 700-830); routes ~line 525.
- `studio/sync-auto.ts` + `studio/members-autosync.contract`: automatic device sync. Publishes this device's edits when
  the cloud head hasn't moved; fast-forwards to a newer head when this device has no unshared edit; otherwise "conflict"
  → manual Compare. It only ever follows the *head*; retained branches are invisible to it.
- `studio/sync-client.ts`, `studio/members-sync.contract`, and the Cloud versions screen in `studio/app.contract`
  (search `"Cloud & offline edits"`, ~lines 1689-1800): Saved branches list (label + "Published/Retained · device id"),
  Compare (A this device / B cloud / C merged, per-conflict Keep this device/Keep cloud/Keep both), "Use cloud locally ·
  keep both histories", local restore points. Notes sync separately (`app-review.ts`, `members-delivery.contract`).
- A separate, older proposal system exists: `agentInbox` / `members-proposals.contract` / `members-approval.contract` /
  `service/approval.ts` (operation-level proposals with approval rules and auto-acceptance of verified level edits).
  Decide whether the two should merge.
- `docs/N8-SYNC-PLAN.md` describes the sync design.

## Questions your recommendation must answer
1. What exactly does "apply all pending agent changes" mean for chains vs superseded restarts vs branches built on a
   new generation? Which branch(es) get applied, and how is that decided (service-side or client-side)?
2. What if Josh edited the episode on a device after the agent's base? (Merge automatically when no overlap? Compare?)
3. Banner: where, what copy, Listen-before-apply, what happens on tap, how Undo works, how every device follows.
4. The Cloud versions face lift: concrete screen structure and copy (who/when/what changed, which one is current,
   one clear primary action per row, hide device UUIDs and hashes).
5. Service/protocol changes needed (e.g. an owner "apply" that publishes a branch as head, marking branches
   superseded/applied, telling the agent its proposal was applied), with file pointers.
6. Should a trusted connection later be allowed to apply its own edits automatically? Guardrails?
7. Edge cases (audio download size for retakes, playing while an update arrives, offline device, two agents) and
   the tests that would prove it (fixtures only; no live calls).

End with a short ranked list: the 3-5 changes to build first.
