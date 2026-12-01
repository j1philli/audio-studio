# W3: pronunciation fixes from the MTG Lore run (items 2–5 and 9)

Source: `run-report.md`, items 2 (no public URL), 3 (pending), 4 (idempotent replay), 5 (bulk save) and 9 (are pronunciations applied?).

## 1. Evidence without a public URL (item 2)

`studio/creative-resources.ts`, `service/creative-api.ts`

- There are now six evidence kinds:
  - `dictionary`, `recording` and `article` cite a public page. They still require an HTTPS `url`, with no credentials in it.
  - `owner` (the owner's by-ear call), `speaker` (the speaker's own statement) and `internal` (an internal document) need no `url`.
- Every kind takes an optional `reference` (up to 500 characters). Use it for where non-public evidence lives, such as `mtglore.db › pronunciations`, a file path or "by ear, Nov 19". The service never fetches it.
- `speaker` was already a kind, but it required a URL. Its URL is now optional, so stored speaker evidence that has a URL still parses.
- If a `url` is given, it must be public HTTPS for every kind. A `file://` link is refused with this hint: "omit url and put the internal location in reference".
- Cited web research (`pronunciation-research.ts`) is unchanged and still requires URLs that the research actually consulted.
- In the app's pronunciation screen (`app.contract`, `studio/pronunciation.ts`, `shapes.contract`):
  - Each source shows a plain label: "Owner's call (by ear)", "Speaker's own statement" or "Internal document".
  - A source without a link shows "No public page" instead of "Open source".
  - A source's reference text is shown when it has one.

## 2. Pending status (item 3)

- Each entry has a `status`: `pending`, `researched` or `chosen`.
- The status is derived, and stored in its normalized form on every save (`pronunciationStatus`):
  - `chosen` when `chosen` is set.
  - `pending` when there are no alternatives.
  - Otherwise `researched`, unless the saver sent `status: "pending"`.
  - In practice, an agent can mark an entry with alternatives as still needing research (for example, Jolrael's "unresolved…" reading). Status is not owner-only.
- Older stored rows that have no status get one derived when they are read.
- `get_show_pronunciations` takes an optional `status` filter. `revision` is always the revision of the whole memory. REST accepts `GET …/pronunciations?status=pending`.
- In the app:
  - A counts line shows "N need research · N researched, none chosen · N chosen".
  - Each term shows a status label, with "on this device" added while a local choice is unshared.
  - A term with no alternatives says so.

## 3. Bulk save (item 5)

- The new tool is `save_pronunciation_evidence_bulk`. It takes `{showId, expectedRevision, requestKey, entries[1..200]}`, and access is propose.
- The memory revision goes up by exactly one per call.
- The return value is `{show, revision, saved, entries:[{id, term, status, revision}]}`.
- **All or nothing.** Each item is checked against the schema and against the agent rules of `save_pronunciation_evidence`. Duplicate ids within the batch are refused too.
  - If any item fails, nothing is written.
  - The error is a 422 with code `bulk_refused`. Its message names the first five failures, and `itemErrors` lists every failure as `[{index, id, term, message}]`.
  - A refused batch does not use up its requestKey, so the corrected batch can reuse it.
- The existing limits of 500 entries and 1 MiB still apply to the whole memory.

## 4. Idempotency bug (item 4)

The cause was the fingerprint. It was `stableJSON([owner, wholeRequest])`, which included `expectedRevision`. The same evidence sent with a newer revision therefore looked like different evidence.

The fingerprint now covers only the evidence: owner, operation, show and entry, minus `expectedRevision`, the entry's `revision` counter and every source's `retrieved` time.

- Replaying the same evidence with the same key returns the original stored result, even after the revision has moved on. The bulk tool behaves the same way.
- Different evidence under a key that was already used gets a 409 with code `request_key_reused` and a clearer message.
- Keys stored before this fix use the old fingerprint format and still replay.
- Regression test: `service/show-resources.test.ts`, "regression: replaying the same requestKey with a newer expectedRevision…".

The descriptions of all three save/select tools explain the replay rule.

## 5. Applying pronunciations to generation (item 9)

**Finding:** Fish did *not* get the chosen pronunciations.

- `speechArguments` only added them as Fish `instructions`, and it threw "exposes no instructions field" when the live schema had no such field.
- The live Fish `text_to_speech` schema has no `instructions` field, as the fixtures and the run report show.
- So once the owner chose a pronunciation for a word in the script, every Fish line containing that word would have failed at `generate_episode`.

**Fix:**

- `respellForSpeech` in `studio/pronunciation-binding.ts` substitutes chosen **respellings** into the text sent to Fish. It applies the episode's `pronunciationSnapshot`, which was captured at prepare.
- How the substitution matches:
  - It matches whole words only. A letter, mark or digit on either side blocks a match, so "Ajanis" and "Ajani2" stay as they are, while "Ajani's" and "Ajani-kin" match.
  - It ignores case.
  - It tries the longest term first, so "Jace Beleren" wins over "Jace".
  - It makes a single pass, so a rendering is never rewritten again.
  - It skips `[directions]` and `<tags>`.
  - It capitalizes a rendering that starts lowercase where the script's word was capitalized.
  - Two different chosen renderings for the same term are refused.
- What stays unchanged: the script, the episode's line and take text, and the retake text. Only `args.text` changes.
  - Retakes are covered too. `takes.ts` now prepends inline tags to the respelled text rather than the raw text.
- IPA and provider notations cannot be spoken as text, so they still go through Fish `instructions` and still block when that field is missing. The error message now says to choose a respelling instead.
- OpenAI (delivery instructions) and xAI (`replace` phrase map) are unchanged.
- The Fish credit reservation (`planScript`) is sized on the respelled text.
- `prepare_episode` and `get_episode` return `appliedPronunciations: [{id, term, rendering, notation, provider, method: text|instructions|replace, lines[]}]`, alongside the captured `pronunciations`.
- Tool descriptions document the behaviour:
  - prepare: "write the script with normal spellings".
  - get and generate: mention `appliedPronunciations`.
  - get_show and select: choices apply to episodes prepared afterwards.
- The app's footer text is updated to match.
- **Proof:** a fixture Fish in `service/show-resources.test.ts` records every `text_to_speech` call. Over MCP the test runs bulk load, owner select, prepare, generate and a worker tick. It then checks:
  - Fish received `Uh-JAH-nee’s roar…` and `[quietly] Not every leonin is uh-JAH-nee.`
  - Fish received the `drama-3` model.
  - The stored script and line text still say "Ajani".
  - `appliedPronunciations` lists lines 1 and 2.

**For the podbot agent:** stop pre-applying respellings in the script. Write normal spellings, have Josh choose respelling alternatives, then check `appliedPronunciations` on the prepared episode.

**Known limitation:** the generated job's project metadata segment (`worker.ts`) records the text that was sent to Fish, which is the respelled text. The episode lines, the script and the takes keep the original text.

## Files

- **Service:** `show-resources.ts` (rewritten: status, filter, bulk, fingerprint), `creative-api.ts`, `mcp/tools.ts`, `production.ts`, `takes.ts`
- **Studio:**
  - `creative-resources.ts`, `pronunciation-binding.ts`, `script.ts`, `pronunciation.ts`
  - Contracts: `shapes.contract`, `app.contract`
- **Tests:**
  - New: `service/show-resources.test.ts` (5 tests).
  - Updated: `pronunciation-binding.test.ts` (Fish respelling, IPA and a new matcher test) and `resource-scope.test.ts` (bulk tool scope).
  - The MCP snapshot (`service/__snapshots__/mcp-registry.test.ts.snap`) was regenerated deliberately. It changes only for the new tool, the new and changed descriptions, the optional `url`, the new kinds, `reference` and `status`, and `appliedPronunciations` in the get_episode output.
- **Native fixture:** `tools/native_pronunciation_fixture.ts` now seeds a pending term and an entry with owner evidence only. It checks their status, label, empty link and reference in the running app, and saves `w3-pronunciation-macos.png` next to this file. The entry indexes in its conflict checks moved from 0 to 2, because the seeded entries come first.

## Gates

- `tools/check.sh`: ok, 466 pass, 0 fail (baseline 460).
- macOS host, under `/tmp/audio-studio-mac.lock`:
  - `tools/native_pronunciation_fixture.ts macos` passed. All status, owner-evidence, conflict, offline and A/B checks hold; 1 mocked research call, 0 paid provider calls. Screenshot: `w3-pronunciation-macos.png`.
  - `tools/native.sh test macos experience.test.contract`: 13 passed, 0 failed, 2 skipped (iOS-only).
- The first native attempt failed because the copied `studio/target` had been built in the primary checkout. The tool said to delete it, and the rebuild passed. The fixture's overwrite of `docs/ui-audit/evidence/navigation-n9-pronunciation-macos.png` was restored to the original.

## Merge notes

- `planScript` and `speechArguments` in `studio/script.ts`, and `service/production.ts`, are also edited in `as-w2` (Fish model field). The W3 hunks are small: a third `pronunciations` parameter on `planScript`, respelled `args.text`, and an `appliedPronunciations` field.
- A broad `biome check --write` rewrites imports to `import type` in about 27 unrelated files. That happened here by mistake and was reverted file by file from the untouched clones. **`as-w2` appears to carry that same churn** (for example, `service/sync.ts` and `service/worker.ts` import `type {Database}`/`type {Store}`).
