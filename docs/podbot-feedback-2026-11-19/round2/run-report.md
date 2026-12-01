# Audio Studio run: Jace Part 2 "Keep Watch", Thu Nov 19, 2026 (America/Edmonton)

Server: audio-studio-trial v0.7.0 (`https://audio.j1philli.gg/mcp`). Client: `process/audio-studio-run/mcp.py`. Raw responses, scripts and test files: `process/audio-studio-run/jace2/`.
Run window: ~2:43–3:05 PM MT. Nothing published, exported to Spreaker or uploaded outside the studio. No OpenAI/xAI spend.

## Result: PARTIAL. Generation is stalled at line 10 of 68 and needs one owner click
- **Episode:** "Jace Beleren, Part 2: Keep Watch", id `a326445f-b209-4fbd-975b-aa9067f586dd`, status `needs_review`.
  - Editor (path pattern taken from get_sync_version, unverified for this episode): https://audio.j1philli.gg/shows/a0310820-295b-41d8-9043-5890417ba740/episodes/episode%3Aa326445f-b209-4fbd-975b-aa9067f586dd
- **Lines:** 9 of 68 succeeded. Line 10 failed twice ("Fish refused this request"). A third take, with the text unchanged and only the tags moved, **succeeded** (take `8181c47e…`, 54.5 s), but it is **not adopted**. Lines 11–29 are `held` and 30–68 are `queued`. None of them were submitted.
- **Blocker:** `resume_episode` says "Request and adopt a replacement take before resuming." `adopt_line_take` is referenced in three tool descriptions but **is not exposed to the agent token**. **Josh (or an owner token) needs to adopt line 10's take 8181c47e in the app**, and then `resume_episode` will finish lines 11–68 (~22.7k credits, already reserved).
- **Pace (lines 1–9):** 151 wpm across 142 s of speech (range 103–168 per line; line 4 is the 8-word "Welcome" line). Line 10's take runs 144 wpm. That's on target with `<slow>` wrapping, so no re-timing.
- **Projected runtime:** ~25 min of narration plus 274 s of music-up gaps (incl. a 30 s Ixalan arrival), 0.75 s line pauses, 2 s ad seams and 7 × 0.8 s long-pause gaps. ≈ 30–31 min total. Estimate only; the episode is not complete.
- **Ad seams** (script stamps): ~13:34 and ~24:56. Both are in the studio as `[AD BREAK: Mid-roll 1/2]` with a 2 s gap. The last seam is ~5 min from the end, which is OK.

## Credits (Fish, studio cap)
| | Credits |
|---|---|
| Owner limit | 50,000 (was 10,000 at first run) |
| Charged, Jace 2 (lines 1–9 + line 10 take 3; 2 failed takes refunded) | 3,238 |
| Charged, two cue/refusal test episodes | 88 + 307 = 395 |
| **Total charged this run** | **3,633** |
| Reserved (Jace 2 held/queued lines 11–68) | 22,734 |
| Available under cap | 23,633 |
| Fish account balance (plan "plus") | 213,520 |
Full Jace 2 estimate is 26,132 (prepare's offline reservation is now ×1 + 16 per line, no longer ×3). Part 1's full render used ~17.3k plus ~5k of fixes.

## What I did
1. **Tools diff** (`jace2/tools.json` vs `tools.json`). Six tools were added: `get_fish_credits`, `get_render`, `render_episode_mix`, `import_owner_music`, `list_music_library`, `save_pronunciation_evidence_bulk`. Ten changed: prepare/generate/get_episode, save_show, retakes, takes, pronunciations, music search, list_shows. None were removed.
2. **Music:** imported the 9 Part 2 picks (8 Scott Buckley plus Magic Tavern, all CC BY 4.0 with license URL, credit line and proof path) as owner tracks. I also imported a 60 s generated-silence track, "Gap (silence)", as a spacer for music-ups. That's 10 items in `list_music_library`.
3. **Script:** `jace2/convert.py` turns `jace/part2-keep-watch.md` (writing-v1) into `jace2/jace2-studio-script.txt`.
   - One paragraph per line: 68 lines, max 982 bytes, nothing near 1,800.
   - The leading `[direction]` sits outside `<slow>`, and the rest is wrapped.
   - Sentences with guild names (Gruul, uh-ZOR-ee-us) and existing `<slow>` spans are left unwrapped.
   - Respellings are as in the .md (Ell-drah-zi, Bell-er-in, OO-gin…), and on air it's "MTG Lore".
   - 62 cues: chapters at each `###` plus Cold open, Welcome, Recap, Sign-off. Bed start/stop per section, with fades as crossfades. Music-ups are silence stings of the script length, so the bed plays un-ducked. Two ad breaks. Extra 0.8 s after `[long pause]` lines.
4. `prepare_episode`: 0 issues, drama-3 pinned in the cast snapshot, 0 pronunciations applied (none chosen yet), reserve 26,132 under the 50,000 limit. Then `generate_episode`.
5. Line 10 refusal, then two retakes (above), a 3-line diagnostic episode (did not reproduce), and the resume blocked.
6. Part-1-style editing tested on a 4-line test episode (`f3d48965…`): `prepare_sync_episode` → branch, `get_sync_version` timeline, `render_episode_mix` (WAV, ~1 s, chapters + attribution) and `propose_sync_edits` (bed in-point via a timing op, gain op). All of these work.

## Weird or broken (feedback for the studio thread)
1. **Blocker: one failed line halts the whole episode, and the agent can't adopt a take.** All later lines go `held`/`queued`. `resume_episode` requires an adopted replacement, but `adopt_line_take` isn't in the agent's tool list even though list_line_takes, request_line_retake and resume_episode all point to it. Agents need adopt (at least for takes they requested), or the queue should keep going past an unrelated failure.
2. **Fish refusals are opaque.** The error says "Inspect the retained response before a new take", but `/v1/audio/<job>` returns 403 for agent credentials ("restricted to their MCP tools") and no MCP tool returns it.
   - The same 842-byte paragraph was refused twice. Moving `</slow>` ahead of the closing `[pause] <soft>One way or another.</soft>` succeeded.
   - A minimal repro of that nesting succeeded, so the cause is unknown.
   - We need the refusal body or reason in `list_line_takes`.
3. **Music upload locks a hash on a metadata typo.** `begin_sync_audio_upload` with the duration rounded to 3 decimals (234.004 vs 234.0037 s) made `finish` fail with "Audio duration does not match", and re-begin with the exact duration failed with "Audio identity was reused with different metadata". I had to change the file bytes to get a new hash. It should allow a small tolerance or a corrected re-begin. The docs should also say the duration must be frames ÷ rate.
4. **The ducker can't be set, and its timing looks like Part 1's trembling ducker.** Beds get duck `{floor, attack 0.2, release 0.6}`, and cues can only set the floor. With 0.75 s line pauses, beds will pump up between every paragraph, which is the exact v1 problem (357 jumps). Part 1's fix was 3 s phrase windows that hold through pauses under 2 s.
5. **Ad breaks render as chapters that run to the end.** In the test render, "Mid-roll 1" was a chapter (kind ad-break) from the seam to the end of the episode, so it would show in MP3 chapter tags. It should be a point marker, or excluded from listener chapters.
6. **No in-point on music cues.** Every bed, intro and sting starts at source 0:00. That meant the 8 s theme tag plays the theme's opening, not its final hit, and beds can't start at the picks' in-points (e.g. The Fall at 0:13) or the Useless Island return. These are fixable only afterwards with per-clip timing ops.
7. **No gap or silence primitive.** Music-ups need an imported silence track used as a sting. It works but is a hack, and the same goes for longer pauses after `[long pause]`. Per-line pause or a `[GAP n]` cue would be cleaner.
8. **Show pronunciations aren't applied.** 172 are saved and 0 are chosen, so nothing was substituted, and the script still has to carry respellings. Once Josh picks, the editor and script will show normal spellings only if we stop baking respellings into the text.
9. **Credits per line are only in `list_line_takes`.** `get_episode` lines have no charged/quoted fields, so it took 17 calls to total the spend.
10. **Test clutter:** three "ZZ test" episodes (one never generated) now sit in the MTG Lore show, and there's no delete tool. Josh can delete `b85a4825…`, `f3d48965…` and `a59d012e…` in the app.
11. **Good changes:** the 50k cap works, `get_fish_credits` is clear, the `model` field validates and is pinned, the reservation is no longer 3×, and owner-music import keeps license records. `render_episode_mix` gives MP3/WAV with chapters, ID3 and an attribution block in ~1 s. Bulk pronunciation save and internal/owner evidence kinds were added (items 2–5 and 10 from the first run are fixed).

### First-run feedback items, status
| # | Item | Now |
|---|---|---|
| 1 | Cap too small / 3× reserve | **Fixed** (50k; ×1 + 16/line; live dry-run quote before each line) |
| 2 | Public-URL-only sources | **Fixed** (kinds owner/speaker/internal, `reference`) |
| 3 | No pending status | **Fixed** (`status: pending`) |
| 4 | Idempotent replay | **Fixed per docs** (bulk fingerprint ignores revision/retrieved), not re-tested |
| 5 | One write per term | **Fixed** (bulk, 200 per call) |
| 6 | No model field | **Fixed** (`model: drama-3`, validated, pinned) |
| 7 | No ad/music/chapter markers | **Mostly fixed** (AD BREAK, CHAPTER, MUSIC cues); no in-points, no volume automation, no gap |
| 8 | No export | **Fixed** (`render_episode_mix`, optional −16 LUFS) |
| 9 | Pronunciations applied? | **Fixed/documented** (chosen renderings substituted for Fish) |
| 10 | No credits readout | **Fixed** (`get_fish_credits`) |
| 11 | No charset on SSE | Not re-checked (client forces UTF-8) |
| 12 | save_show allowed | Still fine |

## Gap list: Jace Part 1 workflow (`process/jace-part1-production-inventory.md`) vs the studio
| Part 1 step | Studio | Notes |
|---|---|---|
| Script → TTS markup (`tts_text.py`, render-time `<slow>`, direction outside, no slow on guild names) | Clumsy | Still done outside (convert.py). The studio stores the rendered markup as the script, so the editor shows `<slow>` everywhere. A per-show "render wrapper" rule would fix it. |
| Chunking discipline (≤ 1 paragraph) | Works | One line = one Fish call; perCallTextLimit 15k. |
| drama-3 + Josh's voice | Works | Pinned in the cast snapshot. |
| Credits log (render-log.tsv) | Works, clumsy | `get_fish_credits` totals; per-line charge only via `list_line_takes`. |
| Pronunciation research, alternatives, Josh's by-ear call | Works | Bulk save, evidence kinds, owner choice in the app. |
| Applying respellings to text | Works once chosen | 0 chosen today. |
| Pronunciation option reels / auditions (Nalar, Selesnyan 6 options) | Clumsy | A retake per option on a real line; no "audition variants" for one word. |
| Whisper QA per chunk (skips, repeats, leaked text, tags read aloud) | Missing (or paid) | No free ASR check. `queue_recording_transcription` uses OpenAI/xAI budgets (default zero). Not run. |
| Name stress / phoneme / DTW checks | Missing | Was custom tooling. |
| Retake a line | Works | `request_line_retake` with text/direction/model. |
| Adopt a take | **Missing for agents** | Owner-only today; blocks resume. |
| Patch one sentence inside a paragraph at the same onset, leftover as true silence | Missing | A take replaces the whole line; no sub-line splice. |
| Cut a sentence (Secretist) | Partial | Timing op can trim a clip's source range; no split, so only head/tail trims. |
| Gap fixes without duplicate audio (fixdup) and the dup audit | N/A / Missing | Timeline moves clips rather than copying audio, so the stutter bug class shouldn't occur. No built-in duplicate or crackle audit. |
| Time-fit (WSOLA) / never rubberband | Missing | No time-stretch at all (fine; avoid). |
| Level fixes (+4.2 dB hushed paragraph) | **Missing boost** | Edit gain is capped at 1.0 (cut only). |
| Music library with license records | Works | `import_owner_music`; needs WAV upload (558 MB for 9 tracks). |
| Beds per section, crossfades at song changes | Works, basic | bed start/stop fades overlap. Not equal-power 4–7 s S-curves (unverified curve). |
| Music in-points, loops, in-song splices (chroma-matched) | Partial / Missing | In-point only via a later timing op per clip; no loops/splices. |
| Swells/dips (29 volume moves in Part 2) | **Missing** | No gain automation; only a constant gain per clip. |
| Music-up gaps (10–30 s) | Hack | Silence sting. |
| Ducking ~18–19 dB, phrase-level, holds through pauses | Partial | Floor is settable (used 0.10–0.12 ≈ −18 to −20 dB); attack/release fixed 0.2/0.6 → pumping risk. No masking QA. |
| Ad seam (song resolves to its real ending, 1 s silence, fade back in from a later in-point) | Partial | AD BREAK gap + bed stop/start works; "real ending" and "later in-point" need timing ops. Seam time can't be pinned across rebuilds. |
| Chapters | Works | CHAPTER cues → MP3 chapter tags. |
| Mid-roll timestamp for Spreaker | Partial | It's in the render's chapter list, but as a run-to-end chapter (weird #5). |
| Loudness −16 LUFS / −1.6 dBTP, MP3 compensation and re-measure | Partial | `normalize` gives −16 LUFS integrated; no true-peak target or limiter is stated; returns loudness. |
| MP3 192k CBR + ID3 + music credit | Works | Bitrate choices; attribution block returned. |
| Stems + Audacity labels / editable project | Replaced | The editor itself is the project (better). No stem export. |
| Versioning (v1…v7, backups) | Works | Sync branches, immutable, owner chooses or merges. |
| Before/after review clips, notes | Partial | Review notes are readable; agents can't write notes (no add-note tool). |
| Documentation "in one place" | Partial | Activity log + branches + script + license records live in the studio. Process notes, QA and the change log still live in files. |
| Show notes / credit block | Partial | Attribution text comes from render; show notes still outside. |
| Clips, YouTube video, captions (stage 6) | Missing | Out of scope for the studio today; still Dev's `build_episode_media.py`. |
| Publish to Spreaker | Missing (by design) | Owner-only; download URL from `get_render`. |

## Next steps
1. **Josh:** open the episode, adopt line 10's take `8181c47e` (the newest, succeeded), and optionally delete the three ZZ test episodes.
2. Then `resume_episode` (agent). Lines 11–68 use ~22.7k reserved credits. If another line is refused, the same stall repeats until adopt is available to agents.
3. After completion: `prepare_sync_episode`, then propose timing ops for in-points (theme tag final hit, The Fall at 0:13, Midsommar recap at ~1:25, ad-seam resolves), then `render_episode_mix` (mp3, normalize) for Josh's listen. Josh's by-ear list below.
4. **By-ear checks:** all-caps respellings that may be spelled out (VRIN, BAHN, ruh-VAYN), AH-mon-ket (Part 1 needed "Ahmonket"), OO-gin, OO-luh-mog, EM-ruh-kool, KOH-zih-lek, NIKS-ih-liss, SAR-kahn, tah-MEE-yoh, Ell-drah-zi, Bell-er-in, and line 10 (re-taken). Lines 1–9 are done; check their names (lines 1–3 cold open: Ell-drah-zi, Bell-er-in; line 6: VRIN, KAL-ist, Emarra, OO-gin).
