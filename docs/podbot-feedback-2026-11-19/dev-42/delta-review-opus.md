# DEV-42 delta review (opus): `git diff 100432f c08ca37`

Verdict: **ship after the two Medium fixes.** No path returns, logs or echoes the key. The console writes only through `textContent`, so there is no XSS. Requests carry `expectedRevision`, the loaded `cap`, and leave out `fishProvider` on remove. `bun test ./service/fish-api.test.ts`: 23 pass, 0 fail.

## Medium

1. **"Check key never calls Fish" is not literally true** (`console.html` `checkfish` → `fishSettings`; app `refreshServiceSettings`). Both call `GET /v1/providers`, which runs `d.fishAccount.read()` (`service/http/owner-routes.ts:200-202`). When Fish is connected and the 60 s cache is stale, that read calls Fish over MCP (`get_credit_balance`). The API key is never sent, but the UI copy, DESIGN.md and FISH-SETTINGS.md all promise no Fish call. The console also now makes this read on every page load and every "Refresh jobs", through `status()` → `fishSettings()`. Fix: add a `?account=cached` (no-read) mode for these callers, or reword the copy to "never sends the key to Fish".

2. **The console key field can receive a saved browser password** (`#fishkey`, `type="password" autocomplete="off"`). Chrome and Safari ignore `autocomplete="off"` on password fields. The page already has a password field for the service pairing token, so a browser that saved that token can offer it in `#fishkey`. If the owner accepts and presses Save, the service seals its own master token as the Fish key and sends it to `api.fish.audio` in the `Authorization` header on the next API take. The server accepts it because it is printable ASCII. Clearing a password field after a successful `fetch` can also trigger a "Save password?" prompt for the Fish key. Fix: put `autocomplete="new-password"` (or a masked `type="text"`) on the field, add the `data-1p-ignore`, `data-lpignore` and `data-bwignore` attributes, and optionally give the pairing token `autocomplete="current-password"` with a hidden username.

## Low

3. **The typed key stays in the field after a failed save** (a 409 conflict or 400 format error). It is a password input (its `.value` is not an attribute), so it is not visible in markup and it does let the owner retry. Leaving it is acceptable; clearing it on any failure is also fine. After a 409, the owner must press Check key to reload `revision`, and nothing tells them so. The server message says "Refresh them", but the console has no Refresh for this section. Fix: call `fishSettings()` automatically when the save throws.
4. **Remove discards an unsaved path choice.** If the owner changes `#fishpath` and then presses Remove, the path is omitted (correct per the design), then `fishSettings()` resets the select to the server value without saying so. Acceptable, but worth a line in the copy.
5. **The console Save is always enabled.** With nothing changed, it still sends `keep` plus the same path and bumps the revision. The app card disables Save in that case. Harmless, but it can make an open app form go stale (`providerLoaded` mismatch).
6. **"Remove saved key" has no confirmation in the console.** The app marks the button `destructive`. One click deletes the key, and if the path is `api` with no env key, API shows start refusing.
7. **The app's Check key has no visible result when nothing changed.** It shows "Checking…" and then the same text. It also refreshes agent connections and production (the `settingsRefreshed` queue), which is heavier than needed. Showing a "Checked just now" note would help.

## Verified OK

- **Rename (`settings`/`environment` → `ui`/`env`):** safe, because 386ca89 was never deployed. A pre-DEV-42 service sends no `fishProvider`, so the console section and the app card both stay hidden. `providerRow` maps unknown sources to `''`.
- **Owner-only access:** an agent token gets 403 on save and on `/v1/providers` (new test). Console `/session` issues only owner sessions.
- **Error text:** a 400 for a malformed key does not echo the key (Zod refine/max messages carry no input; tested). `apiKeyError` and server errors reach the DOM only through `textContent`.
- **New test:** covers sealing (the row holds no plaintext), UI over env, remove falling back to env, an agent unable to set the path, and no key in responses, the DB and files, or the log sink. Gap: nothing exercises `console.html` itself; a small DOM test against the request bodies would lock down findings 1 and 2.
