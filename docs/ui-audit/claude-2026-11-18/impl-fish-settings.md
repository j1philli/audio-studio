# Fish Audio settings: app side (2026-11-19)

Scope: the app half of `docs/providers/FISH-SETTINGS.md`, i.e. Settings › Providers & limits.
The owner asked: "why does it say 10000 credits? we have more than that. polish this all up too."
The 10,000 was never the Fish balance. It was the service's hard-coded `FISH_CREDIT_CAP` minus what
had been reserved. The page now keeps the two apart: **Account** shows the real Fish balance and
**Spending limit** shows the owner's own cap. The service endpoints are being built at the same time
by another agent. This code follows the doc and is tested against a stand-in service.

## What changed

### View (`studio/app.contract`, Providers route, around line 2378)
- **Provider picker:** it is the first section now. It lists **Fish Audio**, OpenAI, xAI (Grok), and
  Fish is the default (`state providerName = "fish"`).
  - The footer says Fish uses the subscription and each provider has its own spending limit.
  - The old separate "Fish Audio" card above the picker is gone. Fish is a page of the picker,
    like the other two.
- **The Fish page** (`if providerName == "fish"`) mirrors the OpenAI and xAI pages: grouped
  sections, plain labels, `RowAction` buttons, and `class=(hostCards ? HostCard : GroupedCard)`.
  - **Connection**
    - Status reads Connected or Not connected.
    - When not connected there is one button, Connect Fish Audio. It is disabled while waiting.
    - When connected there are two: Reconnect, and Disconnect. Disconnect is a red `RowAction`,
      the same as Revoke on Agent connections; the destructive role is on the confirm button. A
      `destructive=true` row button drew as a bordered pill on the Mac, next to a plain Reconnect.
    - While waiting it shows a spinner row: "Waiting for approval on fish.audio…".
    - Errors shown here: sign-in, disconnect, and the service's own Fish error.
    - The footer changes with the state.
  - **Disconnect confirm:** an `alertdialog` called "Disconnect Fish Audio?", with Disconnect
    (destructive) and Cancel. It is shaped like the Revoke device dialog.
  - **Account** (shown only when connected)
    - Plan.
    - Credits remaining, from Fish, tabular numbers.
    - The service's `accountError` and any Refresh error, as alerts.
    - Refresh ("Refreshing…" while it runs).
    - Footer: "Updated 2 minutes ago. Your balance on fish.audio."
  - **Spending limit**
    - A credit field (numeric keyboard) followed by "credits".
    - The save error is shown inline.
    - Save is disabled until the value changes.
    - Footer: "The most this service may spend on Fish Audio, separate from your Fish balance.
      Generation stops when it's reached. A limit of 0 keeps Fish off."
  - **Usage:** Used, Held for running work, Available, each in credits, plus a footer.
- **OpenAI and xAI pages:** unchanged, with two small fixes.
  - The save error moved inline above Save. It was a separate card at the bottom of the page.
  - Save now reads "Saving…" while it runs.
- **Trial wording is gone.**
  - The Draft Generate checklist's Fish row now says
    "Connected · 8,500 credits left under your limit".
  - `studio/script.ts` now says "An episode can have at most 2,000 turns."
  - Not changed: the `trial.service` secret key and `assets/trial.wav`. They are internal names,
    and renaming the key would forget every paired credential.

### State (`studio/members-settings.contract`)
- **`fishConnected`** comes from the Fish row's `configured` on `/v1/providers`. It falls back to
  `production.connected` (`/v1/status`) when the service has no Fish row yet.
- **Auto-detect after Connect**
  - `afterFishSignIn` sets `fishWaitUntil = performanceNow() + 180000`.
  - The poll is `task watchFishApproval when top(nav).name == "providers" and fishWaitUntil > 0`,
    running `every(3000, …)`, the same shape as `checkAssistant`.
  - Each tick sends `refreshServiceSettings`, skipped while one is already pending, until Fish
    is connected or the deadline passes. The deadline is measured in time, not by counting ticks.
- **Switching provider clears the last save reply** (`providerSaved = none` in `setProvider`).
  Without that, a Fish limit error was still showing on the OpenAI page, as seen in a screenshot.
- **New mutations:**
  - `fishAccountRefreshed` refreshes `providerSettings`.
  - `fishDisconnected` refreshes `providerSettings` and `production`.
- **`providerCapNow`** is the saved limit as text. For Fish that is `formatNumber(cap, "decimal")`;
  for OpenAI and xAI it is dollars. The form loads from it, and Save compares against it.

### Data module
- **`studio/provider-settings.ts`** (new)
  - `providerRow` maps each service provider onto exactly the `ProviderStatus` fields, so extra
    fields such as `account` can't fail the resource. It flattens `account` into `hasAccount`,
    `plan`, `remaining` and `updated`.
  - `accountUpdated` builds the "Updated …" text on the service's clock, read from the Date header.
  - `fishCredits` parses whole credits from 0 to 1,000,000,000. Commas are allowed.
- **`studio/sources-provider.ts`**
  - `providerSettings` now uses the rows above.
  - New: `refreshFishAccount`, which calls `GET /v1/providers?refresh=fish`.
  - New: `disconnectFish`, which calls `POST /v1/fish/disconnect`, expects `{connected:false}`,
    and sets the library's `connected` to false.
  - `saveProviderSettings` accepts `"fish"`, but only with `key: {action:"keep"}` and a credit `cap`.
- **`studio/app-service.ts`**
  - New `dated()`: `api()` plus the reply's Date header. Data sources have no `Date.now()`.
  - `saveProviderAvailability` skips the Fish row. Before this, any `fish` row would have made it
    throw "Invalid provider connection status." on every refresh.
- **`studio/shapes.contract`:** `ProviderStatus` gains `hasAccount`, `plan`, `remaining`,
  `updated` and `accountError`.

## Tests
- **`studio/tests/provider-settings.test.ts`** (new, mocked `fetch`, the style of the pairing
  tests), 7 tests:
  - the rows' exact fields;
  - a failed balance read;
  - the "Updated" wording;
  - the credit limit's body (`provider:"fish"`, `key:{action:"keep"}`, `cap:25000`) and its
    refusals;
  - Refresh's `?refresh=fish`;
  - Disconnect, and what the library holds after it;
  - availability skipping Fish.
- **`tools/native_fish_settings_fixture.ts`** (new): a stand-in service on the granted
  `127.0.0.1:4318`, built like the pairing fixture. It runs two plans.
  - **`tools/fish-settings-connect.test.contract.in`, iOS simulator only.** Connect calls
    `openURL`. On the Mac host that opens the owner's real browser, and earlier runs of this pass
    did pop fish.audio up on their desktop.
    1. Fish is the default and shows Not connected. Connect waits, the second 3 s check sees the
       approval, and the account and usage appear.
    2. Disconnect, then Connect again. The waiting state gives up after 3 minutes.
  - **`tools/fish-settings.test.contract.in`, macOS and iOS.** The stand-in starts already
    connected, and nothing taps Connect or Reconnect. On macOS the fixture checks that `/connect`
    was never called.
    1. Refresh shows a new balance, then the account error. A credit limit of 12.5 is refused
       inline, 25,000 saves, and Available follows. The OpenAI page still shows its key field and
       dollar limit, and doesn't carry over Fish's error.
    2. Disconnect: Cancel keeps the connection; confirming disconnects.
  - Afterwards the fixture checks the calls it received: exactly one save (with the key kept),
    the Connect count, one Disconnect per plan and two refreshes.
  - Run it with `bun tools/native_fish_settings_fixture.ts macos|ios [--sim <udid>]`. Add
    `--serve` to run only the stand-in; it takes `POST /__fixture` to set its state.
  - **Never drive Connect or Reconnect on the Mac host.**
- **`tools/native_agent_fixture.ts`:** its two provider drives now
  `type provider-choice openai` first, because Fish is the default.

Existing testIds kept: `provider-choice`, `provider-connect-fish`, `provider-fish-status`,
`provider-fish-error`, `provider-cap`, `save-provider`, `provider-error`, `provider-key`,
`provider-connected`, `remove-provider-key`, `provider-background-work`. New ones:
`provider-fish-waiting`, `provider-reconnect-fish`, `provider-disconnect-fish(-confirm|-cancel)`,
`provider-fish-plan`, `provider-fish-remaining`, `provider-fish-updated`, `provider-fish-refresh`,
`provider-fish-account-error`, `provider-fish-refresh-error`, `provider-fish-used`,
`provider-fish-reserved`, `provider-fish-available`, `provider-fish-service-error`,
`provider-fish-disconnect-error`.

## Notes for the service side
- The app reads `revision` and `providers[]` from `/v1/providers`. On the Fish row it uses:
  - `configured`, `error`, `cap`, `used`, `reserved`, `available`;
  - `account.plan`, `account.remaining`, `account.checkedAt` (epoch ms);
  - `accountError`.
- The "Updated …" text uses the reply's `Date` header as "now".
- `POST /v1/fish/disconnect` must answer `{connected: false}`. The app treats any other reply
  as a failure.
- The Draft checklist still reads `/v1/status` `budget − reserved`. Once `budget` is the
  configured limit, that row is right.

## Gates (2026-11-19)
- **Contract build:** clean, with the 2 baseline `tamber-unreachable` warnings.
- **`tools/check.sh`:** green (459 pass).
- **macOS** (under `/tmp/audio-studio-mac.lock`):
  - `tools/native.sh test macos navigation-model.test.contract transport-shell.test.contract`:
    7/7 and 6/6 passed.
  - The Fish fixture, shared plan only: 2/2 passed, and `/connect` was called 0 times.
- **iOS** (simulator `9B3701AE…`, built with `tools/native.sh ios`):
  - `navigation-model`: 7/7 passed. `transport-shell`: 4 passed, 2 skipped.
  - The Fish fixture: the Connect plan 2/2 and the shared plan 2/2 passed; Connect ran twice.
- **Screenshots** in `.tools/claude-pass/fishui/`, iPhone 402×874 (`ios-*`) and Mac 1280×800 with
  platform chrome (`mac-*`):
  1. not connected
  2. waiting
  3. connected with account
  4. limit saved (4b scrolled down to Usage)
  5. error
  6. disconnect confirmation
  7. OpenAI page
- **The Mac screenshots came from drives that tapped Connect, which opened fish.audio in the
  owner's browser.** That is why the Mac now runs no Connect drives, and the screenshot script
  refuses `macos`. A Mac "waiting" capture would need the app to skip `openURL`; future
  waiting-state captures are iOS only.
- **Not covered by these runs:** `tools/native_agent_fixture.ts`, which runs the real service. I
  only added `type provider-choice openai` to its drives. Also, on the Mac a disabled `RowAction`
  such as Save looks the same as an enabled one; the host doesn't dim it. That is the Mac host's
  existing look, not something this change introduced.
