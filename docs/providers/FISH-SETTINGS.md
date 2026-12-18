# Fish Audio settings (v1)

Fish becomes a first-class provider next to OpenAI and xAI. The old hard-coded
`FISH_CREDIT_CAP = 10000` (a "trial cap") becomes an owner-set **credit limit**, and the app
shows the real Fish account from the MCP tool `get_credit_balance`.

## Service
- `GET /v1/providers` (owner): `providers` gains an entry for `fish`:
  `{provider: "fish", configured: <Fish OAuth connected>, error, managedKey: false, unit: "credits",
    cap, used, reserved, charged, available, account: {plan: string, remaining: number, perCallTextLimit?: number, checkedAt: epochMs} | null, accountError: string}`.
  `cap` is the owner's credit limit; `used`/`reserved`/`available` follow the same meaning as the
  other providers (`available = max(0, cap - used - reserved)` as Fish reservations work today).
  `account` comes from `get_credit_balance`, cached 60 s; `?refresh=fish` forces a fresh read.
  A failed read leaves `account` as the last good value (or null) and sets `accountError` in plain words.
  `limitChangedAt` (epoch ms) and `limitChangedBy` (the owner's paired device name, else `"Owner"`) say
  when the credit limit last changed value; both null if it never changed (round 4, also on
  `get_fish_credits` and a show's `fish-limit`).
- To change only the global limit, post `{"provider":"fish","key":{"action":"keep"},"expectedRevision":N,"cap":"unlimited"}`
  to `/v1/providers/settings`, using the current revision for N. A whole number from 0 to 1,000,000,000
  restores a cap. Zero blocks new spending. Missing and null caps are rejected.
- With **No limit**, Fish `cap`, `budget`, `creditLimit`, global `limit` and global `available` read as
  null in HTTP and MCP responses. Effective `remaining` and quote `available` stay numeric when a show
  has a cap and are null otherwise. The owner status at `/v1/status` includes `fish.showAvailable`
  keyed by show ID for shows with their own cap. Usage and reservations keep accumulating.
  `maxCredits` still limits which lines are queued using their current reservations. A later
  Fish dry-run can increase the reservation, subject to the active global and show caps.
  Fish billing, account balance, API keys, provider path and dollar limits are independent.
- The two non-null provider tables store -1 for unlimited Fish credits. Limit history records null.
  An older server blocks new spending until the owner saves a numeric cap. Update older apps before
  editing Fish settings because they can interpret a null cap as zero.
- Existing installs keep today's behaviour: until the owner sets one, the Fish limit is 10,000.
  Replace every use of `FISH_CREDIT_CAP` with the configured limit (budget checks, reservations,
  `/v1/status.budget`, MCP tools). `FISH_CREDIT_CAP` stays only as the default.
- `POST /v1/fish/disconnect` (owner) → `{connected: false}`: forgets Fish OAuth tokens, client
  registration, verifier and discovery state. Existing receipts and jobs stay readable.
- Copy: no "trial" wording for Fish (console, README, MCP descriptions).

## App (Settings › Providers & limits)
- Provider picker: **Fish Audio**, OpenAI, xAI (Grok). Fish is the default selection.
- Fish page sections, mirroring the OpenAI/xAI pages:
  - **Connection**: Status (Connected / Not connected); Connect Fish Audio, or Reconnect and
    Disconnect (destructive, confirm). After Connect, the app checks the status every few seconds
    while Providers is open, for up to 3 minutes, and shows "Waiting for approval on fish.audio…".
  - **Account**: Plan, Credits remaining (from Fish), "Updated <relative time>", Refresh.
  - **Spending limit**: No limit option, credit limit field and Save, with a footer explaining it caps what this
    service may spend, independently of the Fish balance. The footer starts with "Changed <relative
    time> on <device>" once the limit has changed.
  - **Usage**: Used, Reserved, Available under the limit.
- Replace "trial credits" wording everywhere (e.g. the Draft Generate checklist's Fish row).

## HTTP API path (DEV-42, MCP 0.17.0)

Fish voices can go out through Fish's HTTP API (`POST https://api.fish.audio/v1/tts`) instead of the Fish MCP connection. Design and outcomes: [DEV-42 DESIGN.md](../podbot-feedback-2026-11-19/dev-42/DESIGN.md).

- **Path:** the owner's global path is `fishProvider` (`mcp` by default) on `POST /v1/providers/settings` (`provider: "fish"`). A show's `save_show` `fishProvider` overrides it, and `null` clears the override.
- **Key:** `key: {action: "replace", value}` seals a Fish API key with the service's credential key, and `remove` deletes it. A saved key wins over `AUDIO_STUDIO_FISH_API_KEY`. The key is never returned. The fish entry reports `apiKeyConfigured`, `apiKeySource` (`ui`, `env` or null) and `apiKeyError`, so the key can be checked without a Fish call.
- **App:** an **HTTP API** card under Connection, shown only when the service reports `fishProvider`. It holds the path picker, the key status, a write-only key field, Save and "Remove saved key". The limit card's Save never changes the key or path.
- **Web console:** the service's page (its address, signed in with the service token) has the same "Fish HTTP API" section, so the key can be added without an app update.
- **Check key:** reads the key's status on the service only (format, and whether a saved key opens) from the cached provider status (`GET /v1/providers?account=cached`), so it never contacts Fish, not even for the balance.
- **No key:** an API show with no key is refused (`fish_api_key_missing`) on quote, generate and retake. It is never sent over MCP instead.
