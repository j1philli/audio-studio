# DEV-41 brief: Fish pronunciation dictionaries in Audio Studio (design review)

This is a request from Pod Bot / Dev, Dec 3, 2026, relayed via T3 Code. Josh approved it in the Pod Bot chat at about 1:38 PM MT: "Yes, build the Fish dictionary and have Dev add support in Audio Studio".

**Reviewers: design only.** Don't edit code, commit, deploy, or make any network call to Fish, OpenAI, xAI, audio.j1philli.gg or Coolify. Read the repo, then write your proposal to the file your task names.

## The spec as given
1. Every Fish quote, generate and retake request sends `pronunciation_dictionary: [{id, version}]` when one is configured: a pinned dictionary id plus version id, set per show through an owner/show settings tool or field. Pod Bot will supply the MTG Lore ids later, so this ships with none set. With none set, behaviour is exactly as today.
2. For a name the attached dictionary covers, skip the respell swap so Fish gets the canonical spelling ("Teferi", not "Tehfairee"); otherwise the dictionary key misses. The covered-terms list is stored per show, or synced by a tool that tests never call. Render-time respelling stays the only respelling layer, and only for terms the dictionary does not cover.
3. Optional: a per-show `latency` (Fish enum `low`, `normal`, `balanced`).
4. Record the dictionary id and version applied to each take, in the job record and in tool output, because Fish silently skips an id or version it cannot resolve.

Rules:
- No real Fish calls in tests; mock them.
- The change is additive, with a schema migration if one is needed; nothing existing breaks.
- Deploy with the usual smoke and rollback pattern, once no renders are in flight.

## What Fish's docs say (read Dec 3)
- **TTS body field.** `pronunciation_dictionary` is either managed refs `[{id, version}]` (at most 3, `additionalProperties: false`; `version` is a version-ID string matching `^[A-Za-z0-9_-]{1,128}$`, never the display number "V1" and never "latest") or inline dictionaries `[{items:[{key, value, type: phoneme|alias, case_sensitive}]}]`. The default is `null`. The two forms can't be mixed in one request.
- **Unresolved refs.** An id or version that can't be resolved is silently dropped, and the request still succeeds. A successful response therefore doesn't prove the dictionary was applied.
- **Matching.** A key is matched as a literal substring, not a whole word, and is ASCII case-insensitive unless `case_sensitive` is set. Overlaps resolve leftmost-longest.
- **Rules and limits.** Phoneme rules are CMU Arpabet for English; IPA is for any language, but only on drama-3. Phoneme rules never change billed length; alias rules do. Limits: 5,000 rules per dictionary, keys up to 256 chars, values up to 1,024 chars.
- **Models.** The model header enum is s1, s2-pro, s2.1-pro, s2.1-pro-free, drama-3, s3-pro. The docs don't say which models honour dictionaries; the examples use s3-pro.
- **`latency`.** Enum `low|normal|balanced`, default `balanced` on the REST endpoint.
- **Dictionary API.** Create (`POST /v1/pronunciation-dictionaries`), publish a version (`POST …/{id}/versions` with the full items list), and list (`GET /v1/pronunciation-dictionaries`, giving id, name, `latest_version_id`, `item_count`). **No documented endpoint returns a version's rules (its term list).** Published versions are immutable.
- **MCP vs REST.** The service talks to Fish only through Fish's MCP server (`https://api.fish.audio/mcp`, OAuth) and its `text_to_speech` tool; it holds no REST API key. **Fish's MCP docs don't document the tool's parameters,** so whether MCP `text_to_speech` accepts `pronunciation_dictionary` or `latency` is unknown until someone reads the live schema. There is no dictionary MCP tool.

## How the code works today (verify, don't trust)
- **Request building.** `studio/script.ts` `speechArguments(text, member, schema, pronunciations, wrapper)` builds every Fish request from the live MCP schema: schema defaults, member options (refused unless the schema has the key), model, `text = speechText(...)` (wrapper, then `respellForSpeech` with the show's chosen picks; `studio/pronunciation-binding.ts`), voice, and instructions (IPA/provider-notation picks go into `instructions` and are refused if the schema has none). Its callers are generation (`service/production.ts` ~1626, validated with `compiledValidator(tool.inputSchema)`), take-reuse planning (~1417), the credit plan and dry-run quotes (`service/credit-plan.ts` `lineArgs`, `{...args, dry_run: true}` at ~364), and retakes (`service/takes.ts` ~589).
- **Job record.** The job stores `args` (the exact Fish arguments) as JSON in `jobs.args`. Take reuse (`store.reusableFish`) matches on `stableJSON(args)`, and cached quotes match on the args too. So anything added to `args` takes part in reuse identity, quotes and the job record automatically.
- **Pronunciation picks.** They live in show pronunciation memory (`show_resources`, served to the app with a **strict** zod parser, `studio/pronunciation.ts`/`creative-resources.ts`). Don't add fields there. Episodes snapshot the show at prepare (`episode.show`, which the app parses with `.passthrough()` in `studio/episode-project.ts`). Picks are refreshed to the show's current ones at quote, generate and retake.
- **Show settings.** `save_show` (`service/mcp/tools.ts` ~912; `production.saveShow`) holds per-show settings such as `renderWrapper`, `checkLines`, `musicLevel`, `adPolicy` and `musicReuseWindow`, stored in `shows.data` JSON (omit = keep, null = remove).
- **Markup lint.** `studio/markup-lint.ts` blocks agents (`markup_lint`) on `name_unpicked` (a show term with no chosen pick, or a name-like capitalized word with no show entry) and on `hand_respelling`.
- **Other readers.** `list_stale_pronunciations` finds lines whose audio predates a pick change. Line checks (`service/line-checks.ts`) use pick respellings as ASR aliases. `prepare_episode`, `get_episode` and `list_line_takes` show `sentText` and `appliedPronunciations`.
- **Versions.** The MCP server version is `service/mcp/endpoint.ts` '0.15.0'. DB migrations (`service/migrations.ts`, `PRAGMA user_version`) are at 13. `mcp-registry.test.ts` snapshots the tool descriptions.
- **Clients.** Josh's installed iPhone and Mac apps must keep working against the new service.

## What to decide (answer each, with file/function-level placement)
1. **Where the config lives:** show data vs a new table; field names; validation (id/version formats); omit/null semantics. Should it be the current show's setting at send time (like picks) or the episode's snapshot?
2. **Covered terms:** where the list is stored, its shape, how it's validated against Fish's limits, how "covered" is matched against a pick's term (Fish matches substrings case-insensitively; our respell is whole-word, NFC, case-insensitive). Picks with IPA/provider notation that are covered should also drop their `instructions` reference.
3. **The live MCP schema doesn't expose `pronunciation_dictionary` (or `latency`):** what happens when one is configured: refuse with a clear code before reserving credits, fall back to respellings, or something else? What's the safest default for Josh's credits and listeners?
4. **Interactions:** take reuse identity, cached quotes, `list_stale_pronunciations` (attaching or bumping a dictionary changes the sent text of covered lines), markup lint (`name_unpicked` and `hand_respelling` for covered terms), ASR line checks (aliases for covered terms), `appliedPronunciations` / `sentText` previews, span retakes, and inline-dictionary use (should we forbid it?).
5. **Reporting:** where the applied id and version show per take (job record field names, `get_episode`, `list_line_takes`, generate/retake replies), and how to make Fish's silent skip visible (e.g. a "sent, unverified" marker; any cheap verification?).
6. **Latency:** worth doing now? Its default when unset (don't send the field?), and how it interacts with take reuse.
7. **Migration and version bumps, the tests to write, and the risks.**
8. **Open questions that need Josh**, listed separately; don't guess at them.

Keep the proposal under ~1,500 words, concrete and tied to the code.
