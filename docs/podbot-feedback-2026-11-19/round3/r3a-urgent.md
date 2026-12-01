# R3a (urgent): duck edits on placed music, take reuse across episodes, tag-span limit at prepare

This round answers Pod Bot's Jace Beleren Part 2 feedback (a 32-minute episode, about 26k Fish credits):

1. Ducking hold, attack and release could not be changed on music that was already placed. Re-preparing the
   episode re-billed every line.
2. An over-long `<slow>` span failed only at generation, which stalled the queue.

None of this calls the real Fish service. The tests use Fish fixtures and tones.

## A. Duck edits on placed music

### The operation

```
{kind: "duck", clip: "<id>", floor?, attack?, release?, hold?}
{kind: "duck", lane: "Music", floor?, attack?, release?, hold?}
```

- **Where it's accepted.** Both `propose_sync_edits` (cloud branches) and `create_edit_proposal` (agent
  proposals) accept it. It comes from the shared op list (`sharedEditOperations` in `service/mcp/registry.ts`),
  so `editOperations` and `syncEditOperations` both get it. The owner accepts the branch or proposal as usual.
  Auto-approval never covers it, because only gain reductions qualify.
- **Fields.** The fields are `floor` 0–1, `attack` 0–5 s, `release` 0–10 s and `hold` 0–30 s.
  - You must set at least one.
  - Fields you leave out keep the clip's current values.
  - On a music clip that isn't ducked yet, the edit turns ducking on, starting from the default (`DEFAULT_DUCK`:
    floor 0.25, attack 0.2, release 0.6).
  - `hold: 0` removes hold.
- **What it keeps.** Fades, gain automation and a looping bed's clock are kept. Nothing is regenerated, and no
  Fish credits are used.
- **`clip`.** The clip must be a music clip (`role: "music"`). Speech is refused with "Clip N is speech, not
  music".
- **`lane`.** `lane` replaces `clip`, and you pass exactly one of the two.
  - The lane is the clips' speaker, which is "Music" for cued music, matched case-insensitively.
  - A lane op expands to one clip op for each music clip on that lane **that already ducks**, in order. It is
    resolved against the state that earlier ops in the same call leave behind, so a `split` followed by a lane
    duck covers both pieces.
  - Un-ducked one-shots, such as stings and music-up silence tracks, are left alone.
  - A lane with no ducked music is refused, and the error names the lanes that do have ducked music.
- **Storage.** Proposals and branches store only clip ops (`resolveLaneOperations` in `studio/proposals.ts`). The
  app's proposal kernel and inbox therefore never see a lane op, and the inbox labels a duck op "Ducking: dip
  0.3 s, recover 1 s, hold 2 s". Replaying the same `requestKey` is idempotent.
- **Code.** The kernel is `editDuck` and `duckedLaneClips` in `studio/mix-controls.ts`, plus the `duck` op in
  `studio/proposals.ts`. Proposal application is factored into `applyOperation`.

### The goal: the Headroom version, zero credits

```
propose_sync_edits {baseVersion: <Headroom>, requestKey, label: "Phrase ducking",
  operations: [{kind: "duck", lane: "Music", hold: 2, attack: 0.3, release: 1}]}
→ render_episode_mix {versionId: <new branch>}
```

Duck is ordinary clip mix data (`ClipMix.duck`), which W10 already renders identically in the app's playback and
native export (`Mix.fill`) and in the service (`render-mix.ts`). The op only edits that data, and all three paths
are tested on it (see Tests).

### The app

- **Per clip.** The clip Mix tab already had Level under voices, Dip before voice, Recover after voice and Hold
  through pauses (W10).
- **Lane-wide.** A placed, ducked music clip now also shows **"Apply this ducking to all N ducked clips on
  Music"** (`mix-duck-lane`). It appears when another ducked music clip shares the lane.
  - It applies the drafted level, dip, recover and hold to this clip and every other ducked music clip on the
    lane, as one undoable edit.
  - The code is the `setLaneDuck` source in `sources-mix.ts`, and `ClipMix` gains a `laneDucked` count.
- **Undo fix.** Undo and redo (the `saved` mutation) now also refresh the Mix tab's `clipMix`. Before this, the
  tab kept showing the pre-undo fades and duck until it was reopened.

## B. Take reuse across episodes

### The rule

When `generate_episode` queues a Fish line, `Store.enqueue` (with `reuse`) looks for a job that meets all of
these conditions:

- its status is `succeeded`, and its audio (`<job>.wav`) is still retained;
- its **arguments are identical**, compared as stable JSON of every argument sent. That covers the text as sent
  (after the show `renderWrapper` and the captured respellings), the voice, model, speed, language and
  instructions, and therefore every billed field (`fishBilledFields`);
- it belongs to **the same show**, through any episode of it. The service is single-owner, so this is also the
  same owner;
- it isn't another provider's job (`provider_jobs`), and it isn't a span retake (`take_splices`), whose audio is
  spliced into another take.

Among the matches, a take that some episode line has **adopted** wins, then the newest. Failed, `needs_review`
(uncertain), held, queued and in-flight jobs are never reused.

### What a reused line gets

- A new job that is already `succeeded`, with `reserved` 0, `charged` 0 and no quote.
- Its own hard link (or a copy) of the audio. Its `result` is the source result plus `reusedFrom`, which is the
  original job. A take that was itself reused points to the root original.
- Fish is never called for it, the worker never sees it, and an automatic line check isn't run on it.

### Estimates and outputs

- **`prepare_episode` and `get_episode` on a draft.**
  - `reuse: {lines, savedCredits}` shows how many lines will be reused and what that saves.
  - Each line has `reusable`, the job it will reuse.
  - `reserved` already excludes the reused lines.
  - The estimate builds each line's exact arguments with the last discovered Fish schema (`knownTools`).
    Without one it assumes no reuse, and generation still reuses.
- **After generation.** Each line has `reusedFrom`, and `reuse` counts the lines that were actually reused.
- **`list_episodes`.** Its summaries still show the gross estimate.
- **Opting out.** `generate_episode {reuseTakes: false}` generates every line with Fish and checks the gross
  reservation. The owner HTTP route `POST /v1/episodes/:id/generate` takes the same flag.
- **Retakes.** `request_line_retake` always calls Fish and never reuses.
- **Documentation.** The rule is described in the `generate_episode` and `prepare_episode` tool descriptions,
  and in the `get_episode` output schema.

### What this means for Jace 2

Re-preparing Jace 2 with a different duck default changes no sent text, so every line that succeeded before is
reused at 0 credits. Two kinds of line still bill:

- a line whose sent text changed: an edited line, a new show pronunciation choice, or a wrapped run that is now
  split because it was over 800 bytes (those runs failed at Fish anyway);
- a line that never succeeded.

## C. Paired-tag span limit at prepare

### The rule

- **The limit.** `FISH_TAG_SPAN_LIMIT = 800` (`studio/script.ts`), from Fish's schema text: "Keep each pair under
  800 UTF-8 bytes: a pair is spoken in one piece, which stops after about 95 seconds".
- **What counts.** A span runs from its opening tag through its closing tag, and the tags count toward its
  size.
  - Every paired `<tag>…</tag>` counts, nested spans included (`tagSpans`). Unpaired tags are ignored.
  - The span is measured in the **sent text**: after the show `renderWrapper` and pronunciation respelling, plus
    any inline retake direction.
- **The issue.** Each span over the limit is a blocking issue (`sentTextIssues`), which names the line and
  speaker, the tag, the opening words and the byte count. For example:

  > Line 2 (Narrator): its `<whisper>…</whisper>` span ("Sentence 1 walks the long road…") is <N> UTF-8
  > bytes as sent; Fish speaks each paired tag in one piece and allows at most 800 (about 95 s). Split the span:
  > close `</whisper>` and reopen `<whisper>` at a sentence boundary, or split the line. If the show renderWrapper
  > made it, split the sentence or exempt part of it (renderWrapper.exemptTerms).
- **Per-call limit.** When Fish states the account's per-call text limit (`perCallTextLimit` from
  `get_credit_balance`, 15,000 bytes on Plus), a line over it is an issue too. `Production.perCallTextLimit`
  reads the cached account snapshot and never calls Fish.
- **At prepare.** `prepare_episode` and `get_episode` list the issues for lines that haven't been generated.
  `generate_episode` refuses while any remain, before reserving anything or calling Fish, so the queue never
  stalls on a span.
- **At retake.** `request_line_retake` refuses with code `text_too_long` and queues nothing.

### The wrapper never makes an over-long span

- **The default.** `wrapForSpeech` still joins consecutive non-exempt sentences into one `<slow>` run.
- **Splitting.** When a run would exceed 800 bytes as sent (respellings counted), it's wrapped in pieces that
  break at sentence boundaries. Each piece holds as many sentences as fit: `<slow>S1 … S8</slow>
  <slow>S9 …</slow>`.
- **Unchanged text.** Runs within the limit are byte-identical to before. Their estimates are unchanged, and so
  is their reuse identity.
- **The one remaining case.** A single sentence over the limit can't be split at a sentence boundary, so it's
  reported as an issue.

## Tests (check.sh 551 → 563)

- **`studio/tests/duck-edit.test.ts` (4 tests).** These cover:
  - `editDuck` merging partial settings, the default, `hold: 0`, the refusals, and that automation and clock are
    kept;
  - lane expansion after a `split`, with the un-ducked sting untouched and the error texts;
  - the inbox label;
  - **the app kernel's golden levels.** The bed climbs to 70% halfway through each 0.75 s pause before the edit,
    and stays at the 20% floor through both pauses after it, then releases over 1 s;
  - the native plan fixture.
- **`tools/audio-test/duck-op-plan.json`.** This is the edited plan and the app kernel's levels every 0.1 s.
  The TypeScript test fails if the fixture drifts. Rewrite it with `UPDATE_DUCK_FIXTURE=1`.
- **`tools/audio-test/main.swift`.** The native kernel renders that fixture within 0.001 of the app kernel, and
  the bed stays at its floor mid-pause. `sh tools/test_audio.sh` passes all checks under the macOS lock.
- **`service/duck-edit.test.ts` (2 tests, ffmpeg tones).** These cover:
  - **the service render.** The "Headroom" version pumps (0.07 at 1.375 s), and a lane duck op through
    `propose_sync_edits` renders sample by sample like the app kernel every 50 ms. The bed holds at 0.02 in both
    pauses and releases into the `[GAP 2]`, and the voice samples are identical. Fish is called 0 times, with 0
    credits used;
  - the refusals for speech, an empty lane, both clip and lane, and no fields;
  - `create_edit_proposal` with a lane op stores clip ops, and replaying it is idempotent.
- **`service/take-reuse.test.ts` (2 tests).** These cover:
  - the re-prepare with a new duck default and one changed line: `reuse` is 2 lines, `reserved` covers only the
    changed line, `reusable` names the jobs, the reused lines are `succeeded` at once with 0 reserved, 0 charged
    and `reusedFrom`, they have their own `.wav` and identical args, and only the changed line reaches Fish;
  - a third preparation reuses everything and points to the root original;
  - `reuseTakes: false` calls Fish for every line;
  - failed and uncertain jobs (even with audio on disk), other shows and other models are never reused;
  - an adopted take beats a newer identical retake until the retake is adopted, and a take whose audio is gone is
    skipped.
- **`service/span-limit.test.ts` (3 tests).** These cover:
  - `tagSpans` with nested spans and UTF-8 bytes, and the boundary at exactly 800 and 801 bytes;
  - the per-call limit;
  - wrapper splitting: every piece is within 800 bytes, the text round-trips, pieces break at sentence ends,
    exempt sentences and directions stay outside, respelling growth counts, and a single over-long sentence
    remains;
  - `prepare_episode`: the long `<whisper>` span is an issue naming the line, tag and bytes, and
    `generate_episode` refuses with 0 Fish calls while the wrapped paragraph passes;
  - `perCallTextLimit`;
  - `request_line_retake` returns `text_too_long` and queues nothing.
- **`service/resource-scope.test.ts` (1 test).** Duck ops (clip and lane) through both tools, and
  `generate_episode` with `reuseTakes`, are out of scope for another show's credential and run for the credential's
  own show.
- **MCP snapshots.** These were updated deliberately:
  - the duck op schema in both op lists;
  - `reuseTakes`;
  - the `reusedFrom` and `reuse` output fields;
  - the descriptions of `prepare_episode`, `generate_episode`, `request_line_retake`, `propose_sync_edits` and
    `create_edit_proposal`.
- **`studio/mix.test.contract`.** A new contract test makes clips 1 and 3 ducked music on the Maya lane, applies
  hold 2, attack 0.3 and release 1 from clip 3's Mix tab with `mix-duck-lane`, checks both clips, and checks
  that undo reverts the change.

## Gates

- `tools/check.sh`: **ok, 563 tests** (baseline 551).
- `sh tools/test_audio.sh`: all checks pass, including the two new duck-op checks, under the macOS lock.
- `tools/native.sh test macos mix.test.contract`: **3 passed** (including the new lane test).
  `tools/native.sh test macos app.test.contract actions.test.contract`: **26 + 3 passed**. Both ran under the
  macOS lock, and nothing that opens a URL was tapped.
- Biome was run only on the changed files.

## Limits

- **Reuse scope.** Reuse is limited to the same show.
- **Tombstones.** A take from a deleted (tombstoned) episode can still be reused, because its audio and
  receipts are kept for audit.
- **Duck lanes.** Duck lanes are matched by speaker name. Music an owner placed under a different speaker forms
  its own lane.
- **Long sentences.** The wrapper splits only at sentence boundaries. A single sentence over 800 bytes needs a
  script edit.
