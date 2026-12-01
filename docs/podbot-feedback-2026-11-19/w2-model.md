# W2: a validated Fish model on the cast (run report item 6)

## Problem
`save_show` accepted `options: {"model": "drama-3"}` without checking it. Nothing said whether the model reached Fish.

In fact, the old code copied any `options` key that the live schema exposes into the Fish arguments. So `options.model` was sent, but nothing documented that or validated it until generation.

## What changed
- **Cast field.** Each cast member now has an optional `model` field, next to `voiceId` and `language`. It applies to Fish members only.
  - Code: `service/production.ts` (`castSchema`) and `studio/script.ts` (`CastMember`).
  - If the field is absent, Fish's live default (`s2.1-pro`) is sent.
  - A non-Fish member with `model` is refused with "model applies to Fish cast members only."
- **Validation in `Production.saveShow`.** The value is checked against the live `text_to_speech` `model.enum`.
  - The enum comes from `Fish.knownTools()`, a new accessor in `service/fish.ts`. It returns the last discovered tool list with no network call, and it keeps that list after the cache expires or is invalidated.
  - Before any discovery, the check falls back to the known list (`FISH_MODELS = ['s2.1-pro', 'drama-3']` in `studio/script.ts`).
  - Unknown values are refused, and the error lists the allowed models: `Narrator: Unknown Fish model "drama-9". Choose one of: s2.1-pro, drama-3. drama-3 is the acting model …`.
- **Deprecated alias.** `options.model` is still accepted.
  - `normalizeCastModel` moves it into `model`, with canonical key order so stored casts compare stably.
  - A member that sets both, with different values, is refused ("conflicts with the deprecated options.model").
  - Stored shows and episode snapshots that predate the field are read through the same normalization (`readCast`).
- **Sending.** `speechArguments` (`studio/script.ts`) sets `args.model` from the member. Both paths that assemble Fish arguments use it:
  - `Production.generate` for episode lines.
  - `Takes.request` (`service/takes.ts`) for retakes. A Fish retake may set `options.model` to use a different model for that take only.
  - Each value is checked against the schema's enum. If the live schema has no `model` property, generation is refused rather than silently dropping the model.
  - The worker sends the stored `job.args` unchanged (`fish.call('text_to_speech', …)`).
- **Episode pinning.** `prepare_episode` snapshots the cast, model included. A later `save_show` does not change the snapshot. A test covers this.
- **MCP surface.** The `save_show` input schema gains `model`, with a description, and `options` gains a deprecation note.
  - The `list_shows` cast output gains `model`.
  - The `save_show`, `prepare_episode`, `generate_episode` and `request_line_retake` descriptions explain the model choice. They also describe drama-3's tag support: `[free-text directions]` and paired tags such as `<whisper>…</whisper>` and `<slow>…</slow>`, at the same price.
  - `service/__snapshots__/mcp-registry.test.ts.snap` was updated deliberately. The diff contains only these description and schema additions.
- **Native app.**
  - `CastEditor` (`studio/app.contract`) shows a **Fish model** picker on Fish members only: "Standard (s2.1-pro)" or "Acting (drama-3)". When drama-3 is picked, the footer mentions tags.
  - `CastMember` (`studio/shapes.contract`) gains `model`.
  - `setMember` (`studio/production.ts`) validates the value, and switching away from Fish clears it.
  - Cast reconciliation (`studio/cast-sync.ts`) treats the model as part of the voice group. `options.model` and `model` therefore don't show up as a false difference.
  - Advanced Fish settings no longer list `model` (`studio/model-controls.ts`).

## Proof
`service/fish-model.test.ts` runs a real `Fish` client against an in-memory MCP fixture. The fixture serves the live-shaped schema (`model: enum ["s2.1-pro","drama-3"], default "s2.1-pro"`) and **records every `text_to_speech` argument object**. No real Fish is called. The tests check:
- Episode lines go out as `{text, voice_id, model: "drama-3"}`. A member with no model goes out with `model: "s2.1-pro"`.
- A retake of the drama-3 line sends `model: "drama-3"`, and a per-take `options.model` override sends `drama-3` for a standard member.
- The episode stays on drama-3 after the show is re-saved with s2.1-pro.
- The live enum is used once discovered: `drama-4` is accepted when the fixture lists it and refused offline. The live list survives `invalidateTools()`.
- The alias normalizes, a conflict is refused, `model` on a non-Fish member is refused, and the MCP `save_show` call round-trips `model` and refuses unknown values with the allowed list.

## Gates
- `tools/check.sh`: **466 pass, 0 fail** (baseline 460; 6 snapshots). The 6 new tests are 4 in `fish-model.test.ts`, 1 in `studio/tests/cast-sync.test.ts` and 1 in `studio/tests/model-controls.test.ts`. `fish.test.ts` gained `knownTools` assertions.
- `tools/native.sh test macos app.test.contract`, run under `/tmp/audio-studio-mac.lock`: **26 passed, 0 failed**, exit 0. That is the 25 existing tests plus the new "Fish cast members pick the Standard or Acting model and it survives a reload".
  - The clone's `studio/target` had been copied from the main checkout, so the first build refused it. It was deleted from the clone only, and the app was rebuilt from scratch.
- iOS was not run. Simulator `2EBD2DEE…` was in use by another worker throughout.

## Merge notes
- An early broad `biome check --write` rewrote imports in about 27 unrelated files: `import type`, `let`→`const`, and `Object.hasOwn`. Those edits were reverted. Unrelated files now differ from main only where main itself has moved on (for example `worker.ts`, `show-resources.ts`, `creative-api.ts`, `providers/config.ts` and `provider-production.test.ts`). Biome was then run only on the changed files.
- Main has advanced in `studio/script.ts` and `service/production.ts` (Fish credit estimate, `planScript` options and respelling). The W2 edits there are local:
  - In `script.ts`: the `model` field, `FISH_MODELS`, `fishModelChoices`, `assertFishModel` and `normalizeCastModel` above `ScriptLine`, plus two small hunks in `speechArguments` (the options loop reads the normalized `options`, and the model is set before `args.text`).
  - In `production.ts`: the import, `readCast`, the `castSchema` `model` field and transform, `fishModels()`, the `saveShow` check, and `readCast` in `shows()`, `show()` and `stored()`.
- Watch for one interaction when merging: `takes.ts` in main passes extra arguments to `store.enqueue`. The W2 hunk in `takes.ts` only changes how `member` is built.
