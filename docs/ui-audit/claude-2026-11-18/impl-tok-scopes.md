# Agent connection access: show and episode scopes (2026-11-19)

Scope: the Settings › Agent connections UI for SEC-7 resource scopes. The service already accepts and returns `resources: {shows, episodes?} | null` and refuses bad ids with `invalid_resources`. I worked in the clone `as-tok` and touched only the connections route, its new create sheet, their state and actions, and the `app.ts` handlers. Evidence is in `.tools/claude-pass/tok/`.

## What changed

- **Create is a sheet.** Agent connections now has a **New connection…** row. It opens the modal route `newConnection` (`/connection/agents/new`, a child of `connections`). The sheet has Cancel, the title, and **Create** (`issue-agent`). Its sections, in order:
  - **Name** (`agent-label`). Enter creates. The footer says why Create is disabled (`agent-hint`): no name, no show chosen, or a show set to specific episodes with none checked.
  - **Permissions.** Read and Propose are shown on and locked. **Allow generation** (`agent-generation`) is the existing switch, so the scope sent is still `read, propose[, generate]`.
  - **Access.** A segmented choice: **All shows** (the default) or **Selected shows** (`agent-access-all` / `-selected`). The footer explains each one.
  - **Shows**, shown only for Selected shows. These are checkmark rows (`agent-show-<id>`) built from the service catalog, `GET /v1/library`, so the ids are the service's own. Each row shows its episode count.
  - **One section per checked show**, with **All episodes** or **Specific episodes** (`agent-episodes-all-/some-<id>`). Specific episodes adds checkmark rows (`agent-episode-<id>`). The footer explains that episodes added later are included with All episodes and left out with Specific episodes.
  - **Closing footer:** "You can’t change a connection’s permissions or access after you create it. To change them, revoke it and create a new one."
- **What Create does.** It sends `resources: null` for All shows, otherwise `{shows, episodes?}`. Only episodes of shows still set to Specific are sent. On success the sheet closes and the existing **Credential ready** section (Copy / Done) appears on the list.
- **Refusals.** When the service returns `invalid_resources`, the sheet shows "A show or episode you chose is no longer on the service. Review the list and choose again." (`agent-issue-error`) and stays open. The catalog refreshes, and any show that is gone drops out of the selection.
- **List rows.** Each row now has an access line (`connection-access-<id>`): **All shows**, or the shows by name, with episodes for narrowed shows. For example, "Night Shift · Signal & Sound: Pilot". The scope line now reads in words, "Read and propose" or "Read, propose and generate", instead of the raw scope list. The Connections section footer repeats that a connection's access can't be changed after it's created, so to change it you revoke it and create a new one.
- **Kept.** Every existing testId (`mcp-address`, `agent-label`, `agent-generation`, `issue-agent`, `copy-agent-token`, `clear-agent-token`, `revoke-<id>`, `refresh-agent-connections`, `connections-open-pairing`) is still there. `agent-label`, `agent-generation` and `issue-agent` now live in the sheet.

## Files

- `studio/app.contract`:
  - Routes: `newConnection`.
  - Shapes: `AgentConnection.access`, `AgentConnections.shows`, `AgentShowChoice`, `AgentEpisodeChoice`, `AgentEpisodePick`.
  - State and derives: `connectionAccess`, `connectionShows`, `connectionNarrowed`, `connectionEpisodes`, `connectionSent*`, `connectionHint`.
  - Actions: `openNewConnection`, `setConnectionAccess`, `toggleConnectionShow`, `setConnectionEpisodesNarrowed`, `toggleConnectionEpisode`, and the updated `issueConnection` / `afterConnectionIssued`.
  - Route handling: `newConnection` was added to the `agentConnections` resource's `when`, to `clearSettingsSecrets`, and to the Settings push list in `follow`.
  - Views: the connections list and the new sheet view.
- `studio/agent-access.ts` (new): `agentShowChoices` (library → choices), `agentAccessLabel` (scope → row label, which also names removed shows and episodes), `agentResources` (request body), `agentIssueError` (plain copy for `invalid_resources`).
- `studio/app.ts`:
  - `agentConnections` also reads `/v1/library`. If that read fails, it falls back to no choices.
  - `issueAgentConnection` takes `(…, selected, shows, episodes)` and sends `resources`.
  - `api()` now attaches the service's error `code` to the thrown Error. The message is unchanged.
- `tools/native_agent_scope_fixture.ts` (new): a local service on `127.0.0.1:4318` with no provider keys and no provider requests. It seeds three shows with fixed ids and three episodes. "Retired Pilot" is deleted the moment a create request names it, so the real route refuses it with `invalid_resources`. The script writes and runs `studio/tools/agent-scopes.test.contract`, then checks what the service stored. `--serve` keeps the service running for drives.
- `tools/agent-scopes.test.contract.in` (new), with three tests:
  1. Create defaults to All shows and the row reads "All shows".
  2. Selected shows narrowed to one episode: the hints, the payload, and the row "Night Shift · Signal & Sound: Pilot", with generation on.
  3. A removed show is refused in plain words, and the sheet stays open.

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` | Only the 2 baseline `tamber-unreachable` warnings. It also type-checks `app.ts`. |
| `bun x tsc --noEmit` (root and `tsconfig.tools.json`) | Clean. |
| `bun test service` | 435 pass, 0 fail (the baseline). |
| iOS `native_agent_scope_fixture.ts ios --sim 2EBD2DEE…` | 3 passed, 0 failed. The service stored exactly `[{Signal editor, generate/propose/read, {shows:[night,signal], episodes:[pilot]}}, {Everywhere, propose/read, null}]`. 0 provider calls (`ios-scopes-3.log`). |
| iOS `navigation-model.test.contract` | 7 passed, 0 failed (`ios-navmodel.log`). |
| macOS fixture test (under the lock) | 3 passed, 0 failed. The stored scopes are the same as on iOS. 0 provider calls (`mac-scopes-2.log`, run after the final contract edit). |
| macOS `navigation-model.test.contract` (under the lock) | 7 passed, 0 failed (`mac-navmodel.log`). |

## Screenshots (`.tools/claude-pass/tok/`)

- `ios-1-connections-empty.png`: the list with the New connection row and its footer.
- `ios-2-sheet-default.png`: the sheet's defaults: the locked Read and Propose switches, the generation switch, and All shows.
- `ios-3-sheet-selected.png`: Selected shows, with two shows checked and Signal & Sound narrowed to Pilot.
- `ios-4-sheet-hint.png`: Create disabled, with "Choose an episode in Signal & Sound, or allow all its episodes."
- `ios-5-list.png`: Credential ready, and rows reading "Night Shift · Signal & Sound: Pilot" and "All shows".
- `ios-6-invalid.png`: the `invalid_resources` refusal in the sheet. Retired Pilot has left the catalog.
- `mac-1-sheet-selected.png` and `mac-2-list.png`: the same screens at 1280×800 with `--chrome platform`.

## Notes

- Port `127.0.0.1:4318` is the only local address the app's grants allow, and other fixtures share it. Run the fixture when the port is free; the iOS and Mac runs were sequential.
- The scope tests need the fixture service, so they live under `tools/` and are not in the default `studio/*.test.contract` suite.
- Create is `bordered-prominent`, like the app's other confirm buttons. On the Mac, the sheet's Cancel and Create sit in the bottom bar (`mac-1-sheet-selected.png`); on iPhone they sit in the navigation bar.
- A credential's access isn't editable, by design (the service has no update route). The UI states this in the sheet and in the list.
