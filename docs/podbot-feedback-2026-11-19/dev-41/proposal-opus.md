# DEV-41 proposal (Opus): Fish pronunciation dictionaries

Design only. All claims below were checked against `round6` (f752555).

## Corrections to the brief

1. **The service can't sync dictionaries.** `service/fish.ts` talks only to `https://api.fish.audio/mcp` over OAuth, with no REST key, and the dictionary API is REST-only. Pod Bot, which has the published items, must push the covered list.
2. **The ASR aliases aren't sent-text aliases.** `server.ts:131` `lineChecks.aliases` lets a *script* that carries a respelling ("Bell-er-in") still get its name checked (`locateTerms`). The dictionary doesn't touch this.
3. **Member `options` forward any key in the live schema,** in cast options and in the retake `options` merged at `takes.ts` ~556. So `latency` or `pronunciation_dictionary` could already be sent per member if the schema has them; `pronunciation_dictionary` must become a reserved key.
4. **Some callers swallow `speechArguments` errors.** `credit-plan.ts` `lineArgs` catches them and falls back to an offline estimate; so do `reuseEstimate` and `pronunciationPlan`. A dictionary refusal needs its own explicit path.
5. **More sites build the sent text:** `production.ts` `plan()` (~970, sizes `reserved`), the `sentText` preview (~1025), `appliedPronunciations` (~1092), the episode list (~1540), `credit-plan.ts` `episodeCredits`, and `markup-lint.ts` `sentText()`.
6. **`episode.show` is a full show copy taken at prepare** (the `renderWrapper` is snapshotted; picks are live), so a new show field would land in every episode snapshot.
7. **`saveShow` returns early on no change** (~668); the new field must join that comparison, or a dictionary-only save does nothing.
8. **Minor:** the IPA `instructions` path (`relevantPronunciations`) matches on NFKC; `respellForSpeech` on NFC. Migrations are at 13 and MCP at 0.15.0, as stated. The app doesn't read `appliedPronunciations` or `sentText`, reads `/v1/library` shows loosely, and parses the episode manifest with `.passthrough()`.

## 1. Where the config lives

`shows.data` JSON: no new table, no DB migration. Add to `Show`, `showInput`, `saveShow`, `saveShowSettings` and the MCP `save_show` input:

```ts
fishDictionary?: {
  id: string;          // /^[A-Za-z0-9_-]{1,128}$/
  version: string;     // same pattern; refuse /^latest$/i and /^v\d+$/i, naming the version-ID form
  covered: string[];   // dictionary keys: ≤5,000, each 1–256 chars after trim, NFC, unique by ASCII case-fold
  label?: string;      // "MTG Lore", ≤160
}
```

- Omit keeps it, `null` removes it, an object replaces it whole. One dictionary per show for now (Fish allows three).
- At save, as `fishModels()` already checks models against `knownTools()`, refuse with `fish_dictionary_unsupported` when the last discovered schema is known and has no `pronunciation_dictionary`. With no schema discovered yet, accept it; the send-time guard still applies.
- **Use the live show setting at send time, as for picks:** a version bump changes the sent text just as a pick change does. Read `this.show(episode.show.id).fishDictionary` (a missing show means none), and strip the field from the `episode.show` copy in `prepare` and the draft update so nothing reads a stale copy.

## 2. Covered terms

- **Stored** as `fishDictionary.covered`, pushed by Pod Bot and held to Fish's limits.
- **A pick is covered only when its term equals a covered key** after NFC, trim, whitespace collapsing and case-folding. Containment doesn't count: for a pick "Teferi Akosa" with only "Teferi" covered, skipping the respelling would leave "Akosa" wrong. Keeping the longer respelling falls out naturally, because only the exactly covered pick is removed and `respellForSpeech` matches longest first.
- **One pure helper,** `fishPicks(rules, covered)` in `studio/pronunciation-binding.ts`, returns the picks minus the covered ones. That also drops a covered IPA or provider-notation pick from `instructions`, because `pronunciationInstructions` sees only what it's given. `Production.episode()` exposes derived `fishPronunciations` and `fishDictionary`; every Fish site in correction 5 uses `fishPronunciations`. OpenAI and xAI paths, and the stored `episode.pronunciations`, stay unfiltered.
- **NFC:** with a dictionary attached, always send NFC text, since Fish matches literal bytes. Today `respellForSpeech` returns the input unnormalised when no pick applied.

## 3. The live schema lacks the field

**Refuse before reserving anything; no silent fallback.** A new `service/fish-dictionary.ts` `assertFishDictionary(schema, dictionary)` throws `Invalid` code `fish_dictionary_unsupported` ("Fish's text_to_speech doesn't accept pronunciation_dictionary; clear it with save_show {fishDictionary: null} to render with respellings"). Call it right after tool discovery in `generate` (before the `prepared` map, so nothing is reserved or queued), `retake` and `quoteEpisode` (refuse rather than return estimates that leave the dictionary out). `speechArguments` gains a last parameter `fish: {dictionary?} = {}` and sets `args.pronunciation_dictionary = [{id, version}]` only when given, throwing if the schema lacks the property.

Why: a fallback renders "Tehfairee" while the owner believes the dictionary is applied, and it makes reuse and quote identity depend on the schema. Refusing costs nothing and is undone with one `null`. `get_episode` reports `fishDictionary.status` (`sent`, `unsupported` or `schema_unknown`) from `knownTools()`, with no network call.

## 4. Interactions

- **Take reuse and cached quotes** follow automatically: the ref is in `args`, which `stableJSON` keys on. Send it on **every** Fish request, as the spec says, because Fish matches substrings and the covered list may be incomplete. The cost: a version bump ends reuse and cached quotes for every line of the show, intros and outros included (open question 2).
- **`list_stale_pronunciations`:** add `covered: boolean` to `AuditEntry`; in `staleForms`, a covered entry's renderings are all stale in sent text, the current pick included. Add `AuditWhere` `'dictionary'` for adopted takes whose sent text contains a covered key and whose `args.pronunciation_dictionary` differs from the current ref (none, or another version); those lines join `retakeSet`. Only the service reads this enum.
- **Markup lint:** add `covered?: string[]` to `MarkupLintContext` and `MarkupSource.covered(show)` in `markup-gate.ts`. On Fish lines only, `name_unpicked` skips a show term or name-like word equal to a covered key; OpenAI and xAI lines still block. `hand_respelling` keeps blocking (a respelled form now misses the key), and its message says the dictionary covers the term. A new `warn` rule, `dictionary_substring`, flags a covered key inside a longer word on a Fish line, under Fish's ASCII case-insensitive substring rule ("Kaya" in "kayak"). Lint's `sentText()` takes the Fish-filtered picks.
- **ASR line checks:** no change (correction 2).
- **Previews:** `sentText` shows the canonical spelling for covered terms. `PronunciationApplication.method` gains `'dictionary'` for covered picks on Fish lines, with `rendering` set to the term as sent; the app doesn't parse it.
- **Span retakes** record their own ref. When the base take's ref differs and its untouched text contains a covered key, `list_line_takes` adds a non-blocking `dictionary_mixed` warning, since one line could otherwise say both "Tehfairee" and "Teferi".
- **Inline dictionaries:** forbid them. Refuse `options.pronunciation_dictionary` in cast and retake options with code `reserved_control`. Inline alias rules would change billed bytes outside our estimate (`fishBilledBytes` counts `text` only) and would be a second respelling layer.

## 5. Reporting

- **Job record:** `jobs.args.pronunciation_dictionary` is the exact request. No new column.
- **Tool output:** each line in `get_episode`, which is also the `generate_episode` reply, gets `dictionary: {id, version, verified} | null` (from the job args, else the planned ref). Each take in `list_line_takes`, also the `request_line_retake` reply, gets the same field via `json_extract(j.args,'$.pronunciation_dictionary')` in the existing query.
- **`verified`** is `false` ("sent, unverified") unless the id and version passed a probe. The probe is free if Fish's dry run counts alias rules (open question 4). Pod Bot adds one alias canary key that never occurs in scripts (e.g. `zqxcanary` → a 40-byte value). An owner tool, `verify_fish_dictionary`, quotes the canary text with `dry_run` twice, with and without the ref. A higher quote proves the ref resolved, and the tool stores `fishDictionary.verified = {version, at}`. Otherwise rely on the `checkLines` name pass and Josh's ears.

## 6. Latency

Don't build it now. Per-member `options.latency` already works whenever the live schema exposes it (and is refused when it doesn't). It is automatically part of reuse and quote identity, and unset means it isn't sent. If quality matters, `normal` is the candidate for offline renders; that's a listening test, not code.

## 7. Migration, versions, tests and risks

- **Migration and versions.**
  - No DB migration. `user_version` stays 13.
  - Bump the MCP version to 0.16.0. Update the `mcp-registry` snapshot and the `save_show`, `get_episode`, `list_line_takes` and `list_stale_pronunciations` descriptions.
  - Deploy follows the usual path once nothing is generating: snapshot, Docker rehearsal, idle check, `deploy_coolify` on Josh's go.
- **Tests** (Fish mocked; `bun test ./service/...`): no dictionary gives byte-identical `speechArguments` output for a fixture matrix; `fishPicks` matching (case, NFC, multi-word, IPA reference dropped); generate sends canonical text plus the ref, refuses on an unsupported schema with no jobs and `reserved` unchanged, never reuses across versions, keys cached quotes by the ref; `quote_episode` refuses; retake and span retake record the ref, `dictionary_mixed` fires, `options.pronunciation_dictionary` is refused; lint passes covered terms on Fish lines but still blocks them on OpenAI lines, `hand_respelling` still blocks, `dictionary_substring` fires; the stale scan flags the old pick and version bumps; save validation (patterns, `latest`/`V1`, 5,001 terms, 257-char key, omit/null, a dictionary-only save bumps the revision, prepare strips it, the save-time schema check); `studio/` parses `/v1/library` and the manifest with the new field.
- **Risks:** substring false hits from short keys like "Kaya" or "Ral" (the lint warns; keep keys at four characters or more); reuse invalidated on every version bump; the covered list drifting from the published version, which we can't read back; the MCP tool never exposing the field (the feature stays dormant); a pick respelling that contains a key by accident (rare).

## 8. Open questions for Josh

1. Does Fish's MCP `text_to_speech` expose `pronunciation_dictionary` and `latency`? Someone with access needs to run `fish_generation_schema` once. Without them, this work is inert.
2. Should the ref go on every Fish line, as the spec says and I recommend, or only on lines that contain a covered key? The second keeps intro and outro reuse across version bumps.
3. Should refusal be the behaviour when the schema lacks the field, or does Josh prefer a respelling fallback, with a visible `dictionary: null` per take?
4. Does a Fish `dry_run` quote reflect alias rules? This decides whether the free canary probe is possible; it's one manual test.
5. May agents with the generate scope set `fishDictionary`, or only the owner?
6. Can the Fish OAuth token call the REST dictionary endpoints? If it can, a real sync and verify becomes possible. Don't assume it can.
