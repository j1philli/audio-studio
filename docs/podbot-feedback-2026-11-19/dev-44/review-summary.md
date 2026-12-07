# DEV-44 plan reviews: summary (Dec 6)

| Reviewer | Model run | Verdict |
|---|---|---|
| Opus | claude-opus-5-5 | Direction right. Blocking: the timing overlap under last-wins (ran `mergeTimeline`), dropped device notes, `published` on retry and resolve. |
| Fable | claude-fable-5-2 | Slice 1 fixes T2. Blocking: the ripple overlap (ran `mergeTimeline`), `episode_lines` as a second authority, `rebaseGeneration` for one line, `published` on replay. |
| Sol | gpt-6.2-sol | Blocking: strict `/history`, Compare before send, two take authorities, one-line adoption, group-level `remote`. |
| Astra | gpt-6.2-astra | Blocking: strict `/history`, Compare before send, the `/retain` transcription pin, take authority, the **master-gain merge bug**, MCP targeting. |
| Grok | grok-4.7 | Blocking: strict `/history`, `published` on replay and resolve, `/prepare` and `/retain` must not move live. |
| Neon | gemini-4-neon (run as -high) | Blocking: strict `/history`, `episodeId` for optional bases, five adoption defects, revert author spoofing, `/choose` bypass. |
| Argon | **not run**: the provider substituted gemini-flash-worker-agy | Counted as a substitute review. Its split-id collision and seed-on-demand points were adopted. |

**Consensus (5 or more reviewers):**
- Keep `/history` at its exact shape.
- `published` = in live.
- 0.18 apps still Compare before sending, so slice 2 is required for devices.
- Live is the authority for takes.
- Use `replaceTake`, not `rebaseGeneration`.
- `audioRevision` must keep counting.
- MCP needs `episodeId`.
- Migration v15 must be re-entrant.

**Verified in code by the author:**
- `sync-client.ts:21-43` and `:338` (strict history);
- `sync-auto.ts:127` (Compare before send);
- `sources-transcription.ts:127` (`/retain`);
- `sync-merge.ts:137` vs `:141` (the master-gain bug);
- `sources-agent.ts:151-152` (the toggle is hidden when `autoApply` is absent).

**Not adopted:**
- Neon: hiding the auto-apply toggle on 0.18. Instead it now means "may edit live", and off = refused.
- Astra and Neon: a separate live-log table. `cloud_branch_state` columns were used instead, which Opus, Fable, Sol and Argon's file preferred.
- Draft: hash generation identity.
- Draft: converting `create_edit_proposal` to a live edit.

All changes are in PLAN.md § "Agreed plan".
