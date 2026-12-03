# DEV-41 Design Proposal: Fish Pronunciation Dictionaries (Gemini)

All code claims in [brief.md](brief.md) were verified against `round6`. Because Fish's REST API has **no endpoint to read back a version's rules** and Audio Studio holds **no Fish REST API key** (OAuth MCP only, `service/fish.ts`), Audio Studio cannot fetch term lists from Fish—whoever publishes a dictionary version must supply `{id, version, coveredTerms}` together.

---

## 1. Config Storage & Live vs. Snapshot

- **New table `show_fish_dictionaries` (migration v14):** `show TEXT PRIMARY KEY, revision INTEGER NOT NULL, dictionaries TEXT NOT NULL, updated INTEGER NOT NULL`, storing 0–3 entries of `{id: string, version: string, label?: string, coveredTerms: string[]}`.
  - **Why not `shows.data`?** `GET /v1/library` (`service/http/owner-routes.ts:227`) returns full `shows.data` to Josh's iPhone/Mac apps (`studio/sources-production.ts:159`), and `prepare_episode` snapshots it into every `episodes.data` row (`service/production.ts:803`). Storing up to 3 × 5,000 terms there would bloat mobile sync and episode rows; splitting refs into `shows.data` and terms into another table would invite version/terms drift.
  - **Never touch `show_resources`:** `studio/pronunciation.ts:8-16` parses `pronunciationMemory` with `.strict()`. Keeping dictionaries in `show_fish_dictionaries` preserves full compatibility with installed iOS/Mac apps.
- **Tools & HTTP:**
  - Add MCP `set_show_fish_dictionaries({showId, expectedRevision?, dictionaries})` and `get_show_fish_dictionaries({showId, includeTerms?})` (`service/mcp/tools.ts`), plus owner HTTP `GET`/`POST /v1/shows/:id/fish-dictionaries` (`service/http/owner-routes.ts`).
  - **Omit/null semantics:** `set_show_fish_dictionaries` replaces bindings atomically (`dictionaries: null` or `[]` clears). `save_show` / `save_show_settings` (`service/production.ts:636, 707`) add only optional `fishLatency` (omit = keep, `null` = clear). `list_shows` projects lightweight summaries `fishDictionaries?: [{id, version, label?, coveredCount}]`.
- **Validation:** Max 3 entries, unique `id`s; `id` and `version` match `^[A-Za-z0-9_-]{1,128}$`; explicitly reject `/^(?:latest|v\d+)$/i` on `version` (blocks Fish's documented `"latest"` / `"V1"` footgun).
- **Live show setting at send time (not episode snapshot):** Read live via `Production.fishDictionaries(showId)` at `prepare_episode` (preview), `get_episode`, `quote_episode`, `generate_episode`, `request_line_retake`, `lint_script_markup`, and `list_stale_pronunciations`—matching `livePronunciations` (`service/production.ts:919`), `adPolicyFor` (`1322`), and `musicReuseWindow` (`409`). Picks and dictionaries are one pronunciation layer; freezing one while refreshing the other causes drift. Historical takes stay immutable in `jobs.args`.

---

## 2. Covered Terms: Shape, Validation & Matching

- **Shape & limits:** Per dictionary, `coveredTerms: string[]`, max **5,000** items, each trimmed non-empty `<= 256` chars, no control chars/newlines, deduplicated by `s.normalize('NFC').trim().toLocaleLowerCase()`, total JSON `<= 2 MB`.
  - Because Fish matches literal substrings, `set_show_fish_dictionaries` returns non-blocking `warnings` for keys `< 3` chars (e.g. `"Ob"` hitting `"Object"`) and for `show_resources` picks whose `term` is a proper substring/superstring of a covered term.
- **Matching against picks (`studio/pronunciation-binding.ts`):**
  - Add pure `filterUncoveredRules(rules: PronunciationRule[], coveredTerms: ReadonlySet<string>)` using exact normalized term equality (`s.normalize('NFC').trim().toLocaleLowerCase()`). Exact term matching avoids silently suppressing an unrelated pick (e.g. `"Urza"`) when a short key (`"Ur"`) is covered. Possessives (`"Teferi's"`) work automatically: skipping the `"Teferi"` rule leaves `"Teferi's"` canonical, which Fish's substring matcher hits.
- **Skip both respellings and IPA/provider `instructions` (`studio/script.ts:944-1000`):**
  - Extend `speechArguments` with optional `fishConfig?: {dictionaries?: {id: string; version: string}[]; coveredTerms?: ReadonlySet<string>; latency?: FishLatency}`.
  - Filter `pronunciations` via `filterUncoveredRules` **before** both `speechText(text, wrapper, activeRules)` (`:980`) and `pronunciationInstructions(text, activeRules.filter(...))` (`:988`). Covered respellings send canonical text; covered IPA/provider picks drop their `instructions` reference so models without `instructions` (`s2.1-pro`, `drama-3`) no longer refuse them. OpenAI/xAI paths (`service/production.ts:1678`, `service/takes.ts:572`) keep unfiltered `pronunciations`.

---

## 3. Live Fish MCP Schema Lacks `pronunciation_dictionary` (or `latency`)

**Fail fast before reserving credits or queueing anything.** Silent drop mispronounces every covered name while burning credits; silent respell fallback breaks dictionary-only terms (no `show_resources` pick) and hides a broken setup.

- In `studio/script.ts` `speechArguments` and callers (`service/production.ts:1626`, `service/takes.ts:589`, `service/credit-plan.ts:314`):
  - If `dictionaries.length > 0` and `!Object.hasOwn(properties, 'pronunciation_dictionary')`: throw `Invalid` (`code: 'fish_dictionary_unsupported'`) before any reservation, instructing the caller to clear the show's dictionary binding (`set_show_fish_dictionaries` with `[]`) to use respellings.
  - Same for `latency` (`code: 'fish_latency_unsupported'`) if missing or enum excludes the configured value.
  - If `compiledValidator(tool.inputSchema)` (`service/production.ts:1633`, `service/takes.ts:608`) rejects the built payload: throw `Invalid` (`code: 'fish_dictionary_schema_mismatch'`) with AJV errors.
- **Reads & discovery:** `prepare_episode` / `get_episode` never crash; if `fish.knownTools()` lacks `pronunciation_dictionary` while dictionaries are set, append a blocking issue to `episode.issues`. Expose `supportsPronunciationDictionary` and `supportsLatency` in `get_provider_capabilities` (`service/provider-tasks.ts:187`), and `schemaSupported: boolean | null` on `set_show_fish_dictionaries`.

---

## 4. Interactions

- **Take reuse (`service/store.ts:285-305`) & quote cache (`service/credit-plan.ts:32-44`):** Both key on `stableJSON(args)`. Including `pronunciation_dictionary: [{id, version}]` and canonical `text` partitions reuse and quotes automatically. Update `lineArgs` (`service/credit-plan.ts:94`) and `reuseEstimate` (`service/production.ts:1417`) to pass live `fishConfig` so keys match `generate`. *Trade-off:* per spec #1, every Fish line carries `pronunciation_dictionary`, so version bumps invalidate reuse for all lines of that show.
- **`list_stale_pronunciations` (`service/stale-pronunciations.ts`, `studio/pronunciation-audit.ts`):**
  1. For Fish takes, covered `show_resources` entries expect **canonical** text in `sent-text`, flagging old takes that sent even the current `chosen` respelling.
  2. Add `where: 'dictionary-version'` to `AuditWhere`: for adopted Fish takes whose script text mentions any covered term (whole-word, case-insensitive) and whose `jobs.args.pronunciation_dictionary` differs from the show's current refs, emit a stale item (`found: "none"|"id@v1"`, `chosen: "id@v2"`) and add to `retakeSet`.
  3. Return `affected` (matching `select_show_pronunciation`) from `set_show_fish_dictionaries`.
- **Markup lint (`studio/markup-lint.ts`, `service/markup-gate.ts`):** Pass `coveredTerms` in `MarkupLintContext`. Exempt covered terms from `name_unpicked` on Fish lines only (`(line.provider ?? 'fish') === 'fish'`), both when absent from `show_resources` and when `chosen === null`. **Keep `hand_respelling` blocking** (a hand respelling breaks dictionary key matching; `suggestedText` restores canonical spelling). Use filtered `activeRules` in `sentText()` (`:328`) for wrapper seam checks.
- **ASR line checks (`service/line-checks.ts`, `service/line-compare.ts`, `service/server.ts:129-139`):** Union `coveredTerms` into `lineChecks.terms(show)` so dictionary-only names get glossary passes and `list_name_occurrences` clips (`glossaryPrompt` already caps at 700 chars). Keep `aliases` for legacy respelled scripts. Pre-filter `wanted` by first-word presence in `locateTerms` (`service/line-compare.ts:523`) so 5,000+ terms stay O(words).
- **`appliedPronunciations` & `sentText` previews:** Pass `coveredTerms` into `sentFishText` (`studio/script.ts:753, 936`; `service/production.ts:1025`) so previews, `reserved`, and 800-byte `sentTextIssues` size canonical text. Add `'dictionary'` to `PronunciationApplication.method` (`studio/pronunciation-binding.ts:107`) so covered Fish terms report `method: 'dictionary'`.
- **Span retakes (`service/takes.ts:589`):** Pass live `fishConfig` to `speechArguments` so regenerated spans apply the dictionary and skip covered respellings.
- **Forbid inline dictionaries:** Add `'pronunciation_dictionary'` to the reserved keys in `studio/script.ts:964` so `cast[].options` and retake `options` can never inject inline `[{items:[...]}]` or override show bindings; also filter it out of `studio/model-controls.ts:89`.

---

## 5. Reporting & Silent-Skip Visibility

- **Job record:** Stored verbatim in `jobs.args` (`pronunciation_dictionary: [{id, version}]`, omitted when unset; preserved by `reuseFish` at `service/store.ts:319`). Extract via `fishDictionariesOf(args)`.
- **Per-take tool fields:**
  - `pronunciationDictionaries: Array<{id: string; version: string}>` (`[]` when none)
  - `pronunciationDictionaryStatus: 'none' | 'sent_unverified' | 'planned'` (never `'verified'`/`'applied'` because Fish silently skips unresolvable refs).
- **Surfaces:** `get_episode` (`service/production.ts:episode` + `agentEpisode`, `service/mcp/tools.ts:1459`: top-level `showFishDictionaries` + per-line fields); `generate_episode` (inherits `production.episode()`); `list_line_takes` / `request_line_retake` / `adopt_line_take` (`service/takes.ts:356`—add `j.args` to `SELECT`—and `:388-405`, adding `sentText` + dictionary fields); `quote_episode` (`service/credit-plan.ts:392`: top-level `pronunciationDictionaries`).
- **Cheap verification:** Without a Fish REST key, MCP exposes no dictionary lookup and `dry_run` gives no resolution signal. Defenses: (1) strict `version` validation rejecting `'latest'`/`'V1'`; (2) inspect retained receipts in `worker.ts` if Fish ever echoes applied refs; (3) audition one covered-term clip via `list_name_occurrences` + free `check_episode_lines` on first use of a new `{id, version}`.

---

## 6. Latency

- **Worth doing now:** Small (~20 lines), additive, zero risk when unset.
- **Placement & default:** Optional `fishLatency?: 'low' | 'normal' | 'balanced'` on `Show` (`shows.data`), set via `save_show` / `save_show_settings` (omit = keep, `null` = clear). **When unset, omit `latency` from Fish requests**—preserves existing behavior, avoids failing if MCP lacks `latency`, and preserves existing take reuse. When set, `args.latency` enters `jobs.args` and participates in `stableJSON(args)` reuse and quote caching.

---

## 7. Migration, Versions, Tests & Risks

- **Migration & versions:** `service/migrations.ts` **v13 → v14** (`show_fish_dictionaries` + `addShowFishDictionaryTables`); `service/mcp/endpoint.ts:34` `'0.15.0'` → `'0.16.0'`; update `mcp-registry.test.ts.snap`, `migrations.test.ts`, `resource-scope.test.ts`.
- **Tests (all mocked Fish MCP, zero network):**
  - `studio/tests/fish-dictionary.test.ts`: `filterUncoveredRules`, `speechArguments` (unset no-op, managed refs, covered respelling/IPA skip, `fish_dictionary_unsupported`/`fish_latency_unsupported`, blocked `options.pronunciation_dictionary`), `pronunciationPlan` (`method: 'dictionary'`), `lintSpeechMarkup` (`name_unpicked` exempt on Fish only; `hand_respelling` still blocks).
  - `service/fish-dictionary.test.ts`: CRUD/validation/warnings, full `prepare` → `quote` → `generate` → `retake` (full + span) asserting exact mocked Fish args & `'sent_unverified'` reporting, zero-credit refusal on unsupported schema, take-reuse & quote-cache invalidation, `list_stale_pronunciations` (`sent-text` + `dictionary-version`), `LineChecks` glossary inclusion, `pronunciationMemory.parse` & `readEpisodeManifest` client compatibility.
- **Risks:** (1) Fish MCP may not expose `pronunciation_dictionary`/`latency` yet; (2) `drama-3`/`s2.1-pro` dictionary support is undocumented; (3) silent drop of bad refs; (4) `coveredTerms` drift (mitigated by atomic updates); (5) short-key substring collisions (mitigated by `< 3`-char warnings).

---

## 8. Open Questions for Josh

1. **Verify live Fish MCP schema first:** Can we run `get_provider_capabilities` (`provider: "fish"`) on prod before coding to confirm whether Fish MCP `text_to_speech` exposes `pronunciation_dictionary` (and its exact shape) and `latency`? If not, should we wait on Fish MCP or add a Fish REST API key path?
2. **`drama-3` model support:** Fish's docs only show `s3-pro` examples. Should we test one `drama-3` line before wiring MTG Lore's dictionary?
3. **Access control:** Should `set_show_fish_dictionaries` be callable by `generate`-scope agents (like Pod Bot / `save_show`), gated by `agentsMaySelectPronunciations`, or owner-only?
4. **Always-send vs. per-line conditional send:** Always sending `pronunciation_dictionary` matches spec #1 and catches unlisted rules, but version bumps invalidate take reuse for *all* lines of the show (even lines with no covered terms). Confirm always-send?
5. **Latency timing:** Ship `fishLatency` in this same release (gated on live MCP schema), or defer until dictionaries are proven?
