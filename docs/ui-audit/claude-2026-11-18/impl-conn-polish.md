# Agent connections: the "add an MCP agent" flow, polished (2026-11-19)

The owner's report, from an iPhone: "the entire flow was weird. It shows credentials ready above
the connection I just made instead of inside it." Before this change, Create closed the sheet,
and a separate "Credential ready" section (Copy credential / Done) appeared on the list screen
above the Connections list. Now the credential stays inside the sheet that made it, and the list
never shows it. Work was done in the clone `as-conn`. Evidence is in `.tools/claude-pass/conn/`.

## The flow now

1. **Create.** In the New connection sheet, Create reads "Creating…" while the request runs. When
   it succeeds, the same sheet switches to a **Connection ready** step. Cancel goes away, the title
   changes, and Create becomes **Done** (`clear-agent-token`, prominent). The step has:
   - a summary card: a green check, the name, the access ("All shows" or the shows by name, read
     back from the service's own row once the list refreshes), what it can do ("Read and propose
     edits" or "Read, propose edits and generate audio"), and the real expiry date from the
     service's reply ("Expires Dec 19, 2026");
   - **Credential**: the token in monospace that you can select, a large filled **Copy credential**
     button (`copy-agent-token`), and the footer "Shown only once. Copy it now and keep it
     somewhere safe. After you tap Done, it can't be shown again.";
   - **Add to Claude Code**: the ready-to-paste
     `claude mcp add --transport http audio-studio <endpoint>/mcp --header "Authorization: Bearer <credential>"`,
     with its own **Copy command** (`copy-agent-command`);
   - **Any other MCP app**: the server address with **Copy address** (`copy-agent-url`), the
     `Authorization: Bearer …` header with **Copy header** (`copy-agent-header`), and a footer that
     says to connect over HTTP ("some apps call it Streamable HTTP").
2. **Copy feedback.** Each Copy button swaps its label and icon to a checkmark and "Copied" for
   1.8 s (`copiedItem`, `copiedReset` keyed by `copyCount`, so a repeat copy restarts the timer).
   Copying a different item moves the "Copied" label to that button. On iPhone the buttons span
   the card; on the Mac each button is only as wide as its label.
3. **Done.** Done clears the credential and dismisses the sheet. A swipe down, Escape, or any
   route other than the sheet also clears it (`clearIssuedCredential`). The list beneath already
   has the new row. There is no credential section on the list anymore: the old
   `issuedToken != ""` block is gone.
4. **Rows.** The Connections section lists the working connections first. Each row is a
   disclosure row showing the name (headline), access, abilities, and "Expires <date>" (or
   "Expires in 30 days" when the service gives no date). **New connection…** is the section's last
   row, with a plus icon. Revoked and expired connections move to a dimmed **No longer working**
   section. A long press on a row opens a **Revoke…** menu. Both that menu and the detail page
   confirm with an alert: "Revoke <name>? Any app using it stops working right away. You can't
   undo this."
5. **Detail page** (`connectionDetail`, `/connection/agents/:connection`, pushed from a row). It
   shows Access, Can, Created and Expires; the server address with Copy; the Claude Code command
   with `<credential>` in place of the token, with Copy; and **Revoke connection** (destructive,
   `revoke-<id>`, with confirmation). The footer reads "Lost the credential? It can't be shown
   again. Revoke this connection and create a new one." A successful revoke goes back to the list.
6. **Errors stay in the sheet.** The refusal for a show that no longer exists still shows under
   the name field, and the sheet stays on the form (`ios-10`, `mac-10`).

## Files

- `studio/app.contract`
  - Route `connectionDetail` (declared after `newConnection`, so `/new` still matches the sheet).
  - The list view: new rows, sections, the long-press menu and the list's alert.
  - The sheet's two steps: one `header` whose children switch, and separate `list`s for each step,
    so the ready step opens at its top.
  - The detail view and its alert.
- `studio/members-settings.contract`
  - State: `issuedId`, `issuedExpires`, `copiedItem`, `copyCount`, `connectionNow`,
    `revokeConnectionAim`/`Name`.
  - Derives: `issuedConnection`, `issuedAccess`, `openConnection`.
  - Tasks: `clearIssuedCredential`, `copiedReset`, `connectionClock*`.
  - Actions: `copyConnectionText`, `finishNewConnection`, `openConnectionDetail`, `aimConnection`,
    `askRevokeConnection`, `afterConnectionRevoked`.
  - Changed: `afterConnectionIssued` keeps the sheet open, and `revokeConnection` now acts on the
    connection the alert names. `copyAgentCredential` was removed.
- `studio/policy.contract`: `agentConnectionRoute`. `connectionDetail` was added to
  `settingsPushRoute` and `pairingRoute`.
- `studio/format.contract`: `mcpAuthHeader`, `mcpSetupCommand`, `connectionAbilities`,
  `connectionLapsed`, `connectionExpiry`.
- `studio/library-ui.contract`: the `CopyButton` component, whose label reads "Copied" after a copy.
- `studio/roles.contract`: `CardInset`, `CardMacInset` and `CardFlush`, so rows of your own parts
  line up with the cards' rows on both hosts.
- `studio/shapes.contract`: `IssuedConnection.id` and `.expires`, and `Time.utcOffset` for
  `formatDate`.
- `studio/sources-agent.ts`: `issueAgentConnection` returns the service's connection id and
  expiry.
- Tests:
  - `tools/agent-scopes.test.contract.in` has 4 tests:
    - The ready step: name, access, abilities, URL, Copy, then "Copied", then back to "Copy" after
      2 s, and Done leaves no token.
    - New: the detail page shows the address and the `<credential>` command without the token,
      Copy works, Revoke's Cancel and then Confirm work, and the revoked row is in state.
    - The ready step for a narrowed connection.
    - The sheet error. Its steps were reordered so the keyboard can't cover Access.
  - `tools/native_agent_scope_fixture.ts`: passes `--storage` through, and also checks the
    `revoked` flags the service stored.
  - `studio/navigation-model.test.contract`: 2 new tests. A connection's address opens its page
    above Agent connections, and `/connection/agents/new` still opens the sheet.
  - `studio/tests/ui-policy.test.ts`: `connectionDetail` is in the settings push routes, plus the
    exact setup command, the header, `agentConnectionRoute` and `connectionLapsed`.

Every testId that still has a control kept its name: `new-agent-connection`, `copy-agent-token`,
`clear-agent-token` (now the ready step's Done), `mcp-address`, `revoke-<id>`, `issue-agent`,
`agent-label`, `agent-generation`, `agent-access-*`, `agent-show-*`, `agent-episode*-*`,
`agent-hint`, `agent-issue-error`, `connection-access-<id>`.

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` | No errors. 3 warnings: the 2 baseline `tamber-unreachable` warnings, plus a `lower-count-plural` warning at app.contract:2390 ("credits", the Fish provider status line). That third warning was already in the clone and is outside this change. |
| `tools/check.sh` | ok: 453 tests pass, 0 fail, plus biome and both `tsc` runs. |
| macOS, under the lock: `native_agent_scope_fixture.ts macos` | 4 passed. The service stored the expected 3 connections, 1 of them revoked. 0 provider calls. |
| macOS, under the lock: `navigation-model` and `pairing` | 9 passed and 3 passed. |
| iOS (`2EBD2DEE…`, storage `claude-conn-*`): fixture | 4 passed, with the same stored result. |
| iOS: `navigation-model` and `pairing` | 9 passed and 3 passed. |

No deployed service was called. Everything ran against the fixture's local service on
127.0.0.1:4318.

## Screenshots (`.tools/claude-pass/conn/`)

The files are `ios-N-*.png` (402×874) and `mac-N-*.png` (1280×800, `--chrome platform`). The steps
are:

1. the list
2. the sheet form
3. Connection ready
4. Copied
5. the setup blocks, with the header copied
6. the list after Done, with no credential
7. the detail page
8. the revoke alert
9. the list with the row under "No longer working"
10. the error inside the sheet

## Notes

- **The iPhone screenshots come from `exact.mjs agent ios`, not the device panel's agent-device.**
  An app launched through agent-device reports a hovering pointer, so `hostCards` is true there and
  the cards lay out like the Mac's. That isn't how the app looks on an iPhone, so the Exact agent's
  captures are the evidence.
- **Port 4318 is shared with the main repo's fixtures.** I held the mac lock for every run that
  served on it, iOS included.
