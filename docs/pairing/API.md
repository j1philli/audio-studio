# Device pairing API (v1)

Goal: nobody copies a server secret into the app. The service's master pairing token
(`STUDIO_TOKEN` or `DATA_DIR/pairing-token`) keeps working for scripts and as an advanced
fallback, but devices pair with short codes and each gets its own revocable owner credential.

## Codes
- 8 characters from Crockford base32 without ambiguous letters (`ABCDEFGHJKMNPQRSTVWXYZ23456789`),
  shown as `XXXX-XXXX`. Input is case-insensitive; spaces/hyphens ignored.
- **Setup code**: exists only while no device is paired (no non-revoked row in `owner_devices`).
  Generated at service start (and regenerated when it expires, 24 h), stored hashed, printed once
  in the service log as a JSON line: `{"msg":"Pair your first device","setupCode":"XXXX-XXXX","expiresAt":...}`
  (the logger must NOT redact this field). Single use.
- **One-time code**: created by an authenticated owner (paired device, console session or master token).
  Valid 10 minutes, single use, at most 5 outstanding (creating a sixth invalidates the oldest).
- Once any device pairs, no setup code exists for the rest of the process; it is offered again only
  after every device is revoked **and** the service restarts.

## Endpoints (JSON; errors are `{error, code, requestId}`)
| Method & path | Auth | Body → result |
|---|---|---|
| `GET /v1/pairing/status` | none | → `{setupAvailable: boolean}` |
| `POST /v1/pairing/redeem` | none, rate limited (5 failures / 10 min per client IP, 30 failures / 10 min global) | `{code: string, deviceName: string (1–80)}` → `{deviceId, deviceName, token}` ; 400 `invalid` (bad body/name, not counted); 401 `pairing_code_invalid` (wrong, used or expired); 429 `pairing_rate_limited` (also for a correct code while limited; `Retry-After` header and `retryAfterSeconds`) |
| `POST /v1/pairing/codes` | owner | `{}` → `{code: "XXXX-XXXX", expiresAt: epochMs}` |
| `GET /v1/pairing/devices` | owner | → `{devices: [{id, name, createdAt, lastSeenAt, current: boolean}]}` (`current` = the calling device's credential) |
| `DELETE /v1/pairing/devices/:id` | owner | → `{revoked: true}` ; 404 `not_found` when unknown or already revoked; revoking the caller's own device is allowed (the app then shows "Not paired") |
| `GET /v1/pairing/me` | owner | → `{device: {id, name} | null}` (null when the caller used the master token or a console session) |

## Credentials
- `token` is `dev_` + 32 random bytes base64url. Stored only as SHA-256 in `owner_devices`
  (`id, name, token_hash, created_at, last_seen_at, revoked_at`), migration **v3**.
- Everywhere the master pairing token is accepted as `Authorization: Bearer …`, a non-revoked device
  token is accepted too (owner). `last_seen_at` updates at most once per minute per device.
- Revocation takes effect on the device's next request (HTTP, MCP, sync); console sessions opened
  with that device token end too. Revoked/unknown tokens get 401 `pairing_required`.
- "Client IP" is the socket peer. Only when `TRUST_PROXY=n` (n reverse proxies in front) is the
  n-th address from the right of `X-Forwarded-For` used instead.
- The app stores the device token in its secure store under the existing key `trial.service`,
  so every existing owner request keeps working unchanged.
