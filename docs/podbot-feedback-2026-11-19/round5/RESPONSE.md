# Response to round 5: the music bed rising in short pauses (2026-11-22)

**Status:** fixed, tested and **shipped** on Nov 22, after Josh approved it (see "Shipped" below). No episode was re-rendered: Jace 2 changes only when Pod Bot renders it again. No Fish, OpenAI or xAI calls were made.

## 1. Diagnosis

The duck follows **voice regions**, which are the spoken line clips. Pauses inside a line never release it; the gaps *between* lines do. Jace 2's episode pause is **0.75 s**. Of the 67 gaps between lines, 49 are 0.5–1 s, 4 are 1.5–2 s (a 0.75 s pause plus a 0.8 s "Gap (silence)" music clip) and 14 are ≥ 3 s. Jace 2 has no `[GAP]` markers.

The kernel (app, native and service alike) used a **linear** attack and release. Without a hold, a duck starts releasing the moment a line ends and only ducks again `attack` seconds before the next one. With 0.6 s release / 0.2 s attack, a 0.75 s pause lets the bed climb most of the way back up and drop again: a pump at every line break. I measured both versions from their stored edit documents (read-only), at 10 ms steps, against the clips' own duck and automation:

| Version | Music-clip ducks (stored) | Bed rise in the 53 gaps under 2 s |
|---|---|---|
| **v6 Headroom** (`945582c9`) | 11 beds `{floor 0.12, attack 0.2, release 0.6}`, 3 theme beds `{floor 0.10, attack 0.2, release 0.6}`: **no hold** | Duck alone: rises in **all 53**. With Pod Bot's hold-emulation automation (−20.29 dB / +1.51 dB points): median **+5.2 dB**, p90 +9.6, max +20.3; every one over 1 dB. This matches "growth in music volume during short pauses all through out". |
| **v7** (`3b58f0f9`) | same floors, `{attack 0.3, release 1, hold 2}` | Duck alone: **0 dB in all 53**; the hold works, and the kernel does not release in short line gaps when hold is set. 16 pauses still rise **+1.2 to +3.6 dB**, all from the script's **swell automation** (+6 dB, 2 s ramp, starting 0.25 s before the line ends), not from ducking. |

The other 22 music clips have no duck at all (stings and the silent "Gap" clips). The show and the episode set no default duck, so every bed's duck came from its cue.

**v7 swell spots (timeline):**
- 2:30.1 (+1.6), 3:57.7 (+3.6), 5:51.6 (+3.6), 8:08.9 (+2.4)
- 9:38.3 (+3.6), 10:44.3 (+1.2), 12:24.2 (+1.6), 13:23.0 (+2.4)
- 16:44.7 (+1.6), 18:14.1 (+1.3), 18:44.2 (+1.6), 22:33.8 (+2.4)
- 24:16.6 (+1.5), 24:44.6 (+2.8), 25:55.5 (+1.2), 29:17.2 (+2.4)

Your own v7 stem measurement (p90 +4.7, max +20.4 dB) also includes the tracks' own dynamics: places where the music itself gets louder, which no duck setting changes.

## 2. Fix

| What | Before | After |
|---|---|---|
| Default duck: `CUE_DUCK` (studio/script.ts) and `DEFAULT_DUCK` (studio/mix-controls.ts). Used by beds with no episode, show or cue duck, by cue settings that give only some fields, by the app's place-music, and by a duck edit that turns ducking on. | `{floor: 0.25, attack: 0.2, release: 0.6}`, no hold | `{floor: 0.25, attack: 0.3, release: 1.5, hold: 2}` |
| Attack and release shape (all three kernels: `duckGain`/`mixGain` in studio/mix-controls.ts, `mixClip` in service/render-mix.ts, `Mix.fill` in studio/modules/apple/AudioEngine.swift) | Linear | Eased raised cosine (`duckCurve`): the bed eases off the floor and into full level, with no corners. Half-way through the release it is half-way up, as before. |
| Scene breaks | A hold bridged every gap shorter than `hold`, `[GAP]`s included, so a short `[GAP]`'s music-up stayed ducked. | A voice region followed by a `[GAP]` marker is `open`, and the hold never bridges it. Real `[GAP]` music-ups always swell; the round-4 music-up layout no longer skips a `[GAP]` as `ducked`. |
| Kernel cache identity | `KERNEL_VERSION` 3 (service), `kernelVersion` 3 (native) | 4: cached mixes from the old kernel aren't reused. |
| MCP `prepare_episode` duck description | "else floor 0.25, attack 0.2, release 0.6, no hold" | "else floor 0.25, attack 0.3, release 1.5, hold 2: the bed stays down through pauses under 2 s between lines and always comes up in a [GAP]" |

Explicit ducks stay exactly as written. A cue, episode or show duck that sets `hold: 0`, or a duck edit with `hold: 0`, still pumps. A duck that leaves `hold` out now inherits 2 s.

## 3. Tests

**New tests:** one scenario run through all three kernels. A constant bed sits under voice regions with **0.3, 0.5, 0.75, 1.0 and 1.5 s** pauses, then a **3 s** gap, then a **1.5 s `[GAP]` scene break**:
- `studio/tests/mix-controls.test.ts` (round-5 block) checks:
  - the new defaults;
  - every short pause stays **within 1 dB** of the ducked level (it measures 0.0 dB);
  - the 3 s gap releases to full;
  - the scene break releases by more than 6 dB, while the same gap without the marker is held;
  - the release eases (the first and last 0.1 s each move less than 2% of the range);
  - `[GAP]` markers mark the region before them `open`.
- `service/duck-hold.test.ts` (new) runs the same scenario through the service's sample-level renderer, which matches the app kernel to within 0.001.
- `studio/tests/duck-edit.test.ts` writes `tools/audio-test/duck-r5-plan.json`. `tools/audio-test/main.swift` renders it natively and matches to within 0.001, and it refuses a non-boolean `open` flag.

**Updated tests:** for the new defaults, the eased curve, the `open` flag and the music-up status (a `[GAP]` under `hold 8` is now `applied`, not `ducked`):
- `studio/tests/duck-edit.test.ts`, `studio/tests/script-cues.test.ts`, `studio/tests/music-loops.test.ts`, `studio/tests/mix-automation.test.ts`
- `service/duck-edit.test.ts`, `service/mix-render.test.ts`
- the MCP tool-list snapshot

**Results:**
- `tools/check.sh`: **691 pass, 0 fail**.
- `tools/test_audio.sh` (native audio): all pass, including both duck parity checks.
- Native app suites: macOS **104 passed, 0 failed** (6 skipped); iOS simulator **104 passed, 1 failed** (5 skipped). The one failure was the simulator losing the foreground ("the app left the foreground"), not a test result: rerun on its own, that file (`app.test.contract`) passed 26/26.

## 4. What you need to do

- **Jace 2:** only changes if re-rendered, and a re-render needs Josh's go.
  - **v7** already holds through every short pause; a re-render would only ease its longer gaps. To remove the remaining rises, drop or move the 16 swells listed above. Keep swells for real scene changes, where a `[GAP]` now always comes up.
  - **v6 Headroom** still pumps on re-render, because its clips store a no-hold duck. A lane duck edit `{kind: "duck", lane: "Music", attack: 0.3, release: 1.5, hold: 2}` fixes it (no credits), or use v7.
- **Future episodes:** the default now holds, so no hold emulation is needed. To mark a scene change, use `[GAP n]` instead of a silent "Gap (silence)" music clip; only a marker is treated as a scene break.

## Shipped (Nov 22, 2026)

Josh approved the studio update at 11:44 AM MT ("I okay the studio update").

- **Service:** live on https://audio.j1philli.gg since **10:57 AM MT (11:57 CST)**. The deploy was requested at 10:51 AM MT with nothing generating, and Coolify finished it at 17:57:13 UTC; the app reports `running:healthy`.
  - Source bundle SHA-256 `e91a923a18ec535100e25aafc0fda1b315846ecf11b05eddf839b1a983f5fdb3`; schema unchanged (v10).
  - It was rehearsed first in Docker on the same bundle: the service started with no restarts, and the new duck default showed in its tools.
- **Kernel v4:** the service doesn't report its kernel version through any endpoint (it is only part of the render cache key). I confirmed it in the deployed bundle instead: the bundle whose fingerprint matches the deploy sets the render kernel identity to 4.
- **MCP:** the live `tools/list` at `/mcp` (66 tools) shows prepare_episode's duck description as "else floor 0.25, attack 0.3, release 1.5, hold 2: the bed stays down through pauses under 2 s between lines and always comes up in a [GAP]".
- **Smoke checks**, read-only, with no Fish, OpenAI or xAI calls and no renders:
  - `/health` ok; `list_shows` answers (MTG Lore).
  - `/v1/library` lists 1 show and 2 episodes.
  - Jace 2 reads normally (ready_for_review, 68 lines, 36 music levels).
  - Job counts are unchanged (151 succeeded, 3 failed).
- **App:** installed on Josh's iPhone at **10:59 AM MT**. Its native engine carries kernel 4 (`tools/test_audio.sh` duck parity passes). The Mac app isn't part of the usual ship path, so it was not installed.
- **Not done, as asked:** no episode was re-rendered. Pod Bot will render Jace 2 itself.
