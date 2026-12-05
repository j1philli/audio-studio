# DEV-43 code review: summary and what changed

Range reviewed: `7c05fef..9de5f38`. Fixes: `5ece71e`. Brief: [code-review-brief.md](code-review-brief.md).

| Reviewer | Model | Result |
| --- | --- | --- |
| Opus | claude-opus-5-5 | 0 blocking, 2 should-fix, nits ([review](code-review-opus.md)) |
| Sol | gpt-6.2-sol | 3 blocking, 4 should-fix, 1 nit ([review](code-review-sol.md)) |
| Fable | claude-fable-5-2 | 0 blocking, 4 should-fix, nits ([review](code-review-fable.md)) |
| Astra | gpt-6.2-astra | 2 blocking, 5 should-fix ([review](code-review-astra.md)) |
| Grok | grok-4.7 (Cursor) | 3 blocking, 4 should-fix, 2 nits ([review](code-review-grok.md)) |
| Neon | gemini-4-neon | **Did not run.** Cursor: weekly usage limit. Antigravity: quota reached (resets in about 68 h). |
| Argon | gemini-pro-orchestrator-argon | **Did not run.** Antigravity quota reached (resets in about 68 h). |

No other model was substituted for Neon or Argon.

## Adopted

| Finding | Raised by | Fix |
| --- | --- | --- |
| Replaying `prepare_episode` made an agent the creator of an owner's episode, so it could delete it (predates DEV-43) | Astra, Sol, Grok (blocking) | The creator is recorded in the insert transaction only (`Production.prepare(…, creator)`); a replay writes nothing. Test: a replay of an owner-archived draft leaves no creator row and `delete_episode` stays refused. |
| Agent sync writes after an await could land after an archive | Astra, Sol, Grok (blocking) | `assertAgentMayChange` right before the write, in the same synchronous turn: `SyncApi.prepare` (generation publish, rebase, marker backfill) and `proposeEdits` (also `match_music_levels`). Tests: an archive during `registerFile`; a late `proposeEdits`; head and versions unchanged. |
| A held alternate retake blocked archive forever (resume never sends it) | Sol, Grok (blocking) | Only a held *current* take (`episode_lines`) refuses; held alternates are allowed and counted in `heldCredits`. Test. |
| `heldCredits` added provider micro-dollars to Fish credits | Opus, Sol, Astra, Grok | `heldCredits` is Fish credits only; `heldProviderMicroUSD` is new, in archive replies, `get_episode`, `list_episodes`, `/v1/library`, the console ("US$0.05 of provider work held") and the apps. Test with both ledgers. |
| `get_episode` lacked `heldCredits` | Sol, Fable, Astra, Grok | Added, with `heldProviderMicroUSD` (null unless archived, as in the list). |
| Owner HTTP routes not pinned; no route-level 409 tests | Opus | `resource-scope.test.ts` pins every owner POST route with an archive class (spend / archive / allowed); generate, resume, retake, `/v1/provider-tasks`, `/v1/transcriptions` and `/again` each return 409 `episode_archived` with nothing queued. Provider tasks and transcriptions now refuse before pricing too. |
| Only 5 of 13 refused tools tested | Fable, Opus | One test calls every tool classed `refused` through its own target (episode, version, context or task) on an archived episode. |
| The owner could not take over an agent's archive | Fable | An owner archive over an agent's makes it the owner's (`episode_archive_claimed` logged). Test. |
| Produce's Unarchive joined two episode ids | Sol, Astra, Grok | `navigation.openArchived` / `openArchivedNote`: one state for the open episode. Test. |
| A prepared draft could not be archived from a show's Drafts | Fable, Astra | The draft row menu has **Archive episode** when the draft was prepared and the service archives. |
| A refresh begun before Archive overwrote it; a repeated draft save dropped the archive fields | Sol, Astra, Grok | An archive sequence in the cached library: a refresh keeps archive state changed after it began. The prepare reply's archive fields are kept (or the cached ones, from an older service). Test for the refresh. |
| Nits adopted | Opus, Fable, Grok, Sol | A repeated generate on a fully queued archived episode returns it again; the agent gate fails closed without a resource index; refusals name the web console first; the held-line refusal no longer suggests Delete; show search says when the match is under Archived; the stale-scan test is no longer vacuous; the rollback command names the checkout it runs from. |

## Not adopted

- **A way for the owner to cancel a held alternate take and release its reservation** (Sol, Grok). A held alternate is already stranded on `main` (resume never sends it, adopt needs a succeeded take). Archive now neither blocks on it nor changes it, and its credits are shown. A cancel path is a money-path change outside this feature; worth its own ticket.
- **Applying scope and archive checks to a `prepare_episode` replay's resolved episode** (Sol). A replay now writes nothing and returns what a show-scoped caller can read anyway.
- **A separate error per screen in the apps** (Fable nit). The archive error shows wherever the archive controls are and clears on the next archive call, as delete's does.
- **Telling an agent labelled "Owner" from the owner in "Archived … by Owner"** (Opus nit). The actor is stored (`owner` or the agent id) and agents are refused on owner archives by actor, not label; only the display could mislead. Left as is.
