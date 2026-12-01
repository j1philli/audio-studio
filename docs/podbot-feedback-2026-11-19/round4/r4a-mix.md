# R4a: mix engine (round 4, lane A)

Jace 3 tool gaps 7 and 10, and the crossfade edit carried over from Jace 2. Fish, OpenAI and xAI were never
called; every test uses DC or tone fixtures. All three renderers read the same project data:

- **app playback and export:** `studio/mix-controls.ts` defines the semantics, and the native kernel
  `AudioEngine.swift` `Mix.fill` runs them;
- **service render:** `service/render-mix.ts`.

## 1. Gap 7: automation on moved loop pieces

**Cause.** Each split or loop piece keeps the original clip's clock (`mix.clock {offset, span}`). This keeps
fades, loop seams and cued swells continuous across pieces, including a split inside a fade. Stored automation is
on that clock. The `automation` edit operation stored `at` unchanged, so on a piece with a clock offset (clip 85)
the points fell before the piece's start and were never heard. Its description said "0 = where
it starts", which was true only at offset 0.

**Fix: the operation is clip-relative.**

- `{kind: "automation", clip, automation: [{at, gainDb, ramp}]}` reads `at` as seconds from where the clip
  starts on the timeline. This holds for split pieces, loop pieces, and pieces moved by timing operations.
- The operation adds `mix.clock.offset` before storing, in `editClipAutomation` (`studio/mix-edits.ts`), so the
  stored data is exactly Pod Bot's v3b hand workaround.
- Agents must stop adding the offset themselves. The `at` description now says so.

**Timing operations re-base the loop seam.** When a timing operation trims a loop piece, a seam edge on the
piece's old edge moves to its new edge (`rebaseSplice` in `editTiming`). In the Jace 3 loop fix, the piece cut at
src 7:16 now fades out over the seam instead of stopping at full level. A move on its own changes nothing.

**Why the stored clock is not reset to 0.** A piece that starts inside its original fade-in or seam fade-in can't
be expressed with a clock at 0 without changing what it plays. The stored format, and so every old document, is
unchanged. The crossfade operation (item 3) does re-base its incoming clip's clock, because it replaces that
clip's fade-in anyway.

**Documentation.**

- `propose_sync_edits` and `create_edit_proposal` say automation times are clip-relative.
- `get_sync_version` says stored `mix.automation` is on `mix.clock`: subtract `mix.clock.offset` to get times
  from the clip's start.
- The structured cue `automation` is measured from where the cue's music starts.

Example, after `{kind:"timing", clip:"85", …}`:

```json
{"kind": "automation", "clip": "85", "automation": [{"at": 2, "gainDb": -3, "ramp": 2}, {"at": 14, "gainDb": 0, "ramp": 3}]}
```

**Risk.** A proposal created before this deploy, with an automation operation on a piece whose clock offset is
not 0, is applied with the new reading when it is approved. On any such piece in a retained proposal, the moves
land later than before.

## 2. Gap 10: master gain

**Edit operation** (`propose_sync_edits`, `create_edit_proposal`):

```json
{"kind": "master", "gainDb": -6}
```

- The range is −24 to +12 dB. 0 removes the gain.
- It is stored as `project.master {gainDb}`. It is absent by default, so old projects keep their bytes and
  identities.
- `get_sync_version.project.masterGainDb` reports it.
- It always goes to the owner for review. Auto-approval refuses it ("affects the whole episode").

**Render option** on `render_episode_mix`:

```json
{"versionId": "…", "format": "mp3", "normalize": true, "masterGainDb": -6}
```

- It adds to the mix's own master gain. The total must stay within −24 to +12 dB, else `invalid_master_gain`.
- It changes the plan, so it is part of the cache identity. A branch with a −6 dB master and a render of its
  base with `masterGainDb: -6` give the same cached render.

**Where it applies.** The plan carries a linear `master`. Every kernel multiplies the summed mix by it before the
soft-clip guard, so `peak`, `clipped` and `limited` describe the signal after the master gain. Loudness
normalization runs after that. Stems are scaled too, so they still sum to the mix.

| Renderer | Where |
| --- | --- |
| App playback and native export | `Mix.init` parses `master`; `fill` applies it before `softClip`. `LiveAudio` rebuilds when it changes. |
| Service | `samplePlan` → `applyMaster` before `toPcm16`. |
| Plan validators and readers | `validatePlan`, `heardPlan`, `sliceRenderPlan`, the codec, sync merge (one "master level" choice) and agent contexts. |

Plans without a master are byte-identical, so `KERNEL_VERSION` and `kernelVersion` are unchanged.

**App UI: MCP only for now.** The clip Mix tab edits one clip, so a whole-episode row has no natural place there.
The app does play, export and review-render a master gain that comes in from a branch or proposal:

- the proposal inbox shows "Master level −6.0 dB · Whole episode";
- a sync conflict shows "Master −6.0 dB".

A master row on the Export screen is the natural follow-up.

## 3. Crossfade edit after generation

```json
{"kind": "crossfade", "from": "41", "to": "42", "seconds": 4}
```

The operation does the same as the script's `[MUSIC: New | bed start | crossfade 4]` (`crossfadeClips`):

- `to` keeps its start and fades in over `seconds`, equal-power;
- `from` is extended from its source, or trimmed, to end `seconds` after that start, and fades out equal-power.

**Requirements and refusals.**

- Both clips must be music, `from` must start first, and they must touch or overlap (within 0.05 s).
- `seconds` is at most 10.
- A request is refused if `from` doesn't have enough source audio left.

**Loop pieces.** It works between loop pieces too:

- the outgoing piece's clock ends at its new end, and its seam fade-out is dropped;
- the incoming piece's clock re-bases to its own start, keeping automation in progress, the fade-out and its own
  seam fade-out;
- the incoming piece's seam fade-in is dropped.

**Test.** Applied to a plain stop/start layout, the operation gives segments identical to the script-time
`crossfade 2` layout, and the service render matches the app kernel sample for sample.

## Tests added

**`studio/tests/r4a-mix.test.ts` (7 tests)**

- **Gap 7, Pod Bot's case.** A looping bed with a cued dip gets a trim, a move and a split, then clip-relative
  dips on the moved piece and the split piece. The stored points equal the hand workaround. Dips sound at
  clip start + `at`. The service kernel agrees with the app kernel.
- **Seam re-basing.** Trim, move and head-trim cases.
- **Master gain, project side.**
  - the operation, the plan and slicing, and the validators;
  - 0 dB restoring the original identity;
  - a master-only commit, the codec round trip and its refusal of a bad value;
  - three-way merge and its conflict;
  - auto-approval, the mailbox label and the audition focus.
- **Master gain, service kernel.** Master gain equals per-clip cuts, and it applies before the guard.
- **Crossfade.**
  - the operation equals the script crossfade;
  - equal-power sum;
  - loop pieces, including an automation ramp in progress;
  - refusals.
- **Native fixture.** The test writes `tools/audio-test/r4a-mix-plan.json`: a crossfade under a −6 dB master,
  with app-kernel levels. Regenerate it with `UPDATE_R4A_FIXTURE=1`.

**`service/r4a-mix.test.ts` (3 tests, through MCP)**

- **Gap 7 golden render.** Matches the app kernel every 50 ms, and the read-back offsets are as documented.
- **Master.** One master operation matches 12 per-clip gain operations within 1 LSB. `masterGainDb` gives the
  same cached render. Totals add up, `invalid_master_gain` is returned when out of range, +12 dB is limited, and
  13 dB is refused.
- **Crossfade.** The operation renders exactly as `crossfade 2`.

**`tools/audio-test/main.swift` (+4 checks)**

- the fixture renders natively within 0.001;
- −6 dB master halves the mix;
- +12 dB master goes through the soft-clip guard;
- a master above +12 dB is refused.

The MCP snapshot was updated. Only these changed:

- `create_edit_proposal`, `propose_sync_edits`: descriptions, `master` and `crossfade` operations, and the
  automation `at` text;
- `get_sync_version`: description;
- `render_episode_mix`: `masterGainDb`;
- `prepare_episode`: cue `automation` text.

## Gates

- `sh tools/check.sh`: ok, **619 pass** (baseline 609, plus 10).
- `sh tools/test_audio.sh`: all pass, under the macOS lock.
- No `.contract` files changed, so no contract UI tests were run.
- No migration.
