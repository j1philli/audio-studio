# Audio Studio run: Jace Part 3 "The Theorist", Fri Nov 20, 2026 (America/Edmonton)

Run window ~3:33–3:55 PM MT. Client `process/audio-studio-run/mcp.py`; files in `process/audio-studio-run/jace3/`.
Nothing generated, published, exported to Spreaker, or uploaded outside the studio. No Fish, OpenAI or xAI spend. Buffer and finalize.py untouched.

## Result (first pass, ~3:50 PM): PREPARED, STOPPED BEFORE GENERATION (credit cap). Superseded by the render below.
- **Episode** "Jace Beleren, Part 3: The Theorist", id `62eee3d9-2d07-44ab-9fe2-1da6492d0f74`, revision 1, status `draft`, 0 script issues.
  - Editor: https://audio.j1philli.gg/shows/a0310820-295b-41d8-9043-5890417ba740/episodes/episode%3A62eee3d9-2d07-44ab-9fe2-1da6492d0f74
  - A review note at 0:00 explains the state.
- **Credits:** `get_fish_credits` = 26,288 used / **23,712 available** of 50,000 (Fish account 190,558 remaining).
  - Prepare estimate (`reserved`): **26,136** = 24,952 sent-text bytes + 16 × 74 lines. Take reuse: 0 lines.
  - Jace 2 actually charged ≈1 credit per byte (25,063 for 25,044 bytes), so expect **~25.0k** for Jace 3, plus ~0.5–1k of retakes. Either way it is over the remaining 23,712.
  - Per the brief, I did not call `generate_episode`. Note that the studio would have held lines unsubmitted once a quote no longer fit, leaving a half-rendered episode.
- **To finish:** Josh raises the owner Fish credit limit in the studio to ~55,000. Then call `generate_episode {episodeId 62eee3d9…, revision 1}`, and run the QC/edit pass below.
- **Estimated runtime** (studio, at Josh's measured 142 wpm): **33:01**. The script note says ~30.5 min at 150 wpm. Jace 2 landed at 32:09 against a 29.7 estimate, so ~32–33 min is likely. No re-timing planned.
- **Mid-roll:** one, as cued (`[AD BREAK: Mid-roll 1]` after line 34, the Meditation Realm music-up, with a 2 s gap). The studio estimate is **~15:32** (script stamp ~14:24 at 150 wpm).

## Ad-break spacing warnings (estimated; no breaks added)
- Segments: **15:32 | 17:29**. Both are over the 12-minute max.
- Suggestion 1: break after **line 18** (≈7:27), giving 7:27 + 8:04. Line 18 ends the Vryn compleation ("…ripped the cable out of his own arm"), right before the 16 s Ravnica music-up and the song change. That's a natural seam.
- Suggestion 2: break after **line 54** (≈24:28), giving 8:56 + 8:33. Line 54 is mid-"The Theorist" (Vraska meets the Survivor, before "nine toes"), so it's not a natural seam. The nearest natural seam is the "Unafraid" section start, a few lines later.
- Adding either needs a script cue plus a writing check. The tail after a break should stay over 3 min.

## What I did
1. **Tools diff** vs round 3 (`tools-2014.json`): no changes (58 tools).
2. **Script check:** `part3-the-theorist.tts.txt` (rebuilt 5:20 PM Nov 19) matches the writing-v1 .md spoken paragraphs exactly (74/74).
   - Every guide respelling is present: Bell-er-in, Ell-drah-zi, SY-leks, KY-uh, KY-toh, teh-FAIR-ee, SHEE-ol-dred, fy-REE-sis, com-PLEE-ted, VRIN, RAH-nuh, al-HAM-uh-ret, ICK-suh-lahn, OO-gin, AL-kwist, ASH-ee-ok, JAHD-zee, ar-KAY-vee-ohs, uh-JAH-nee, VAL-guh-voth, EM-ruh-kool, OH-krun, ah-KOH-suh, zhal-FEER, AH-vish-kar, kah-LAH-desh.
   - Jori En is not in this script. Plain by design: Elesh, Bolas, Garruk, Oko, Narset, Tarkir (Josh: plain), Tam (Josh: plain).
   - New plain names for by-ear checks: Silmot's Crossing (plain in Jace 1 as aired), Hexhaven, Echoverse, Omenpaths, Seedcore, Realmbreaker, Duskmourn, Strixhaven, Pewter, Annie Flash, Dross Pits, Loot.
   - Show pronunciations: 0 chosen, so the respellings stay baked in.
3. **Music:** imported 7 tracks as owner music with CC BY 4.0 license records: The Old Ones, At The End Of All Things, Catalyst, Falling Together, Signal to Noise, Last and First Light, Unraveling.
   - All are from `jace/part3-music-picks.md` and `music/library/` (proofs in `music/library/proofs/tracks/`). Into The Wilds was already in the studio.
   - Library ids: `jace3/musiclib-after.json`.
4. **Converter** `jace3/convert3.py` builds `jace3/jace3-studio-script.txt` (74 lines).
   - It asserts the words are unchanged vs the .tts.txt.
   - Leading `[direction]` sits outside the tags. `<slow>` pairs are split at sentence boundaries, max **755 bytes** (limit 800). The existing `<slow>` in line 14 is kept.
   - `[PAUSE 1.55]` follows each `[long pause]` line (episode pause 0.75 s, ad gap 2 s).
5. **Setup (Jace 2 v7 equivalent, set before generation):**
   - Episode duck: floor 0.12, attack 0.3, release 1, hold 2 (theme beds floor 0.10).
   - Every bed uses `level auto`. Song changes use `crossfade 4` (equal-power).
   - Theme tag = Into The Wilds final hit (3:39.8–3:47.8), as a fixed-gain 0.7 intro with no duck. Level auto was kept off it because that is what broke the Jace 2 sting.
   - In-points: Old Ones 0:00–1:05 loop; housekeeping At The End 0:00–1:25; Last and First Light restarts at 1:35 after the seam; Unraveling from 0:45; recap At The End from 3:05; closing theme from 3:20.
   - 29 script swells and dips are inline volume moves (+3/+4/+5/+6 and −3/−5/−8 dB, 2 s ramp, 10 s hold, 3 s back). The Elspeth hit uses a 1 s ramp and 3 s hold.
   - 15 `[GAP n]` music-ups replace the old silence-sting hack.
   - The pre-seam LFL fades out 3 s into the break.
6. Deleted my own first draft (`a31af401…`, prepared with the 0.35 s default pause by mistake) and re-prepared it with 0.75 s.

## Planned post-generation pass (when the cap is raised)
1. `generate_episode`. Poll; auto-split and retake any refusal.
2. `check_episode_lines` (free ASR), `audit_episode_audio`, and `list_name_occurrences` for the names above.
3. `prepare_sync_episode`, then check `musicLevels`.
   - Expect hand fixes on the theme tag and the pre-break LFL ending (level auto flattening music-ups), and on the closing theme's natural ending (timing op so it ends at 4:06.8).
   - Check the beds that may loop (Unraveling from 0:45 for ~7+ min; Last and First Light from 1:35).
4. `render_episode_mix` MP3 normalized to −16 LUFS / −1 dBTP. Local ebur128, clip, click and gap-jump checks. Save to `/workspace/podcast/jace3/studio-render/`. Add review notes.

## New tool gaps (for Dev)
1. **No credit quote for a whole episode before committing.** prepare gives bytes + 16/line (26,136), but the real charge is ~1/byte (~25.0k). A free whole-episode dry-run total (Fish's quote) would let us decide "fits / doesn't fit" without guessing.
2. **No partial-generate control.** Generating with too little headroom silently holds lines mid-episode. An option like "generate lines 1–N" or "refuse if the estimate exceeds remaining" would make budget stops explicit.
3. **Swell/dip hold is in seconds, not "until the next line/cue".** Script volume moves usually span a paragraph whose length isn't known before audio. A "hold: line" or "until next cue" option would avoid guessing 10 s.
4. **prepare can't update an existing draft.** Fixing one parameter (pause) needed a new episode and a delete. `prepare_episode` with episodeId, or an "update draft" call, would avoid clutter.
5. **Ad-spacing suggestions ignore natural seams.** Suggestion 2 (after line 54) lands mid-scene. Preferring chapter, music-change or `[GAP]` boundaries near the balanced point would make the suggestions usable as-is.
6. Still open from Jace 2: crossfade/curve op after generation, level-auto exclusions plus a peak check, loop-point snapping, weak name checking, owner-only pronunciation picks.

## Render attempt, Fri Nov 20 ~3:48–3:50 PM MT: blocked, cap still 50k
- I was told Josh raised the studio Fish cap to 55k. `get_fish_credits` at ~3:48 PM and again at ~3:50 PM still showed **limit 50,000, used 26,288, available 23,712**. `get_episode` 62eee3d9 showed creditLimit 50,000, no show limit, remaining 23,712.
- **Not generated.** The episode is still a draft, and no credits were spent.
- The owner limit is set in the studio app (owner only; agents have no tool to change it). Possible causes: the change wasn't saved, it was made on a different setting (a show limit or the Fish account), or it hasn't propagated yet.
- Tool gap: `get_fish_credits` has no "limit last changed at/by" field, so an agent can't tell an unsaved change from a delay.


# Render: Fri Nov 20, ~3:53–4:35 PM MT (COMPLETE)

**Go-ahead:** relayed from Josh ("cap should be good now", t174u). At 3:53 PM `get_fish_credits` read **limit 150,000** (Josh set more than the 55k asked for), used 26,288. I held myself to the original ~55k intent: Jace 3 budget at most ~28.7k.
Nothing published, exported to Spreaker or uploaded outside the studio. No OpenAI/xAI. No breaks added. Buffer and finalize.py untouched.

## Result
- **Final branch** "J3 v3: re-time (clock offset)" `b5ff33b2a5bd0f4954e6fbfa38be47306766fee11a21c47e7795875e207a1fa5`.
  - Editor: https://audio.j1philli.gg/shows/a0310820-295b-41d8-9043-5890417ba740/episodes/episode%3A62eee3d9-2d07-44ab-9fe2-1da6492d0f74/sync/b5ff33b2a5bd0f4954e6fbfa38be47306766fee11a21c47e7795875e207a1fa5
  - Chain:
    - seed `f672c988…`
    - J3 v1: headroom, sting, pre-break, opening, closing `6b0b1b9e…`
    - J3 v2: LFL loop and line 47 `6f790958…`
    - (v3 `f7ab6254…` is broken: automation ignored because of the clock offset; skip it)
    - **J3 v3b** `b5ff33b2…`
- **Runtime 31:41.2** (1,901.17 s). One mid-roll at **14:56.7** (896.72 s), with a 2 s gap.
- **Chapters:** 0:00 Cold open, 0:44.5 Welcome, 2:11.4 The Strike on New Phyrexia, 6:08.5 Home, 9:57.7 The Plan, 14:57.7 The Meditation Realm, 17:10.0 The Theorist, 24:01.5 Unafraid, 27:27.1 Happy Birthday, 30:11.6 Recap, 31:12.9 Sign-off.
- **MP3:** `/workspace/podcast/jace3/studio-render/mtg-lore-jace-beleren-part-3-the-theorist-v1.mp3` (192k CBR, 45.6 MB).
  - Signed link in `audio-studio-run/jace3/mp3-signed-link-v1.txt`, expires ~5:31 PM MT; refresh with get_render 09634a38-d655-4b66-98aa-c7027de968fe.
- **Loudness (ffmpeg ebur128 on the MP3):** **−16.1 LUFS, −1.1 dBTP, LRA 5.4**. Studio: limited by the −1 dBTP ceiling (pre-master peak −1.15), MP3 compensation +0.1.
- **Credits:** Jace 3 = **24,952** (74 lines, all first takes; 0 refusals, 0 retakes). Studio 51,240 used of the 150,000 limit (98,760 available); Fish account 165,606.

## Mix pass (all free, retained branches)
1. **Headroom:** every clip −6 dB. The seed mix sat at −11 LUFS speech with 12,984 full-scale samples; v1 has 0 samples ≥ −1 dBFS and a −1.15 dBFS max.
2. **Theme tag** (Into The Wilds 3:39.8–3:47.8, fixed gain 0.7): was −4.5 LU vs speech. Raised +5 dB to **+0.5 LU**.
3. **Pre-break** Last and First Light music-up (870.7–895.7): was −3.6 LU. Raised +3 dB to **−1.2 LU**. The track's real ending is a 30 s near-silent decay, so it isn't usable as a button; it keeps the 3 s fade into the seam.
4. **Signal to Noise opening** music-up (577.7): was −6.3 LU. +3 dB for 17 s, now −4.1 LU (the script asks for low drones).
5. **Closing theme:** now plays Into The Wilds' natural ending (src 3:38.5–4:06.8) instead of cutting at 3:48, at +3 dB. The full close went from +3.6 LU (hot, near clipping) to −2.5 LU.
6. **Last and First Light loop:** the bed ran into the track's silent tail (7:16–7:49: ~25 s of near-silent bed under lines 49–50, plus a 40 ms digital dropout at 21:09) before looping to 1:35. It now loops at src 7:16. The loop piece's dips and swells had to be re-timed by hand (see tool gap 7). Verified from the music stem: −3 dB at 21:47.7, +3 at 22:29.3, −5 at 22:38.4.
7. **Hushed line 47** (−4 LU vs the speech median): +2 dB.
8. Level auto gave the beds +3.3 to +7.6 dB (speech −10.9 LUFS raw). It didn't touch the sting, because the sting used fixed gain this time.

## QC (final branch)
- **Studio audit:** 0 clipping, 0 clicks, 0 crackle, 0 silence gaps.
  - 1 "duplicate" at 22:53.7: the script's own parallel ("a man who knew nothing… the man who knew every part"). Benign.
  - 3 dropouts at 31:40.5: Into The Wilds' own final silence. Benign.
  - The v1 dropout at 21:09 is gone after the loop fix.
- **Local checks:** max −1.15 dBFS pre-normalize; 0 click candidates (2nd-difference); the only music-stem jump is Falling Together's own piano entrance at 7:38.8 (ducked to −32 dB).
- **Line levels:** after the line-47 lift, no line is more than 3 LU off the speech median.
- **Music-ups vs speech (LU):**

| Time | LU | Note |
|---|---|---|
| 0:50 theme | −0.7 | |
| 5:43 Vryn | −4.6 | script "falls toward near silence"; −8 dB dip |
| 7:08 | −1.3 | |
| 8:20 | +1.4 | |
| 9:37 | −4.1 | |
| 11:04 | 0.0 | |
| 11:38 | +0.7 | |
| 13:00 | +1.8 | |
| 14:30 pre-break | −1.2 | |
| 16:50 | +1.6 | |
| 23:51 | +3.6 | |
| 27:15 | +2.6 | |
| 29:04 | +0.4 | |
| 30:01 | −2.6 | |
| 31:26 close | −2.5 | |

  Jace 2 v7 ranged −3.9 to +3.6.
- **Pumping** (music stem, pauses vs under speech): median −0.9 / p90 +3.4 / max +7.0 dB (Jace 2 v7: −0.1 / +4.7 / +20.4). The worst spots (after lines 7, 69, 65) are tracks opening up, not release.
- **ASR:**
  - Studio `check_episode_lines` (base.en): 67 ok, 6 warn, 1 fail.
  - Warns: "Jace and" → "Jason" merges (lines 6, 25, 31, 33, 72) and Elesh → "elishnorn" (line 10).
  - Fail: line 54, repeated "you're" at ~23:33. Local medium.en and small.en with word timestamps both hear "every time you're unafraid" once, so I didn't retake it. **Check by ear.**
  - Local small.en (VAD) and medium.en per line: every low score was a decoder dropout that read clean on the other decoder (lines 1, 6, 15, 32, 37, 39, 42, 43, 55, 59, 61, 62, 66, 67). small.en's "I am afraid ×6" on line 38 is a hallucination (medium.en: clean; pace 115 wpm with a pause).
  - Lines 48 and 73 each lost one word on one decoder ("maker", "parts") but are clean on the other.

## By-ear list for Josh (MP3 times)
- 0:20, 0:44: Bell-er-in. 17:27, 28:09: Ell-drah-zi.
- 2:27 (L8): SY-leks, teh-FAIR-ee, KY-uh, Realmbreaker. 3:09–3:21 (L10): Elesh Norn, Dross Pits. 3:37 (L11): SHEE-ol-dred, fy-REE-sis. 4:38 / 13:15: KY-toh.
- 6:08 (L16): com-PLEE-ted, VRIN. 8:40 (L22): RAH-nuh Bell-er-in, al-HAM-uh-ret. 7:23: ICK-suh-lahn.
- 10:31 / 14:57: OO-gin. 11:19: AL-kwist Proft. 11:58 (L30): ASH-ee-ok, Oko, Annie Flash, Omenpaths. 13:15 (L32): VAL-guh-voth, Duskmourn, Tarkir. 13:43 (L33): AH-vish-kar, kah-LAH-desh.
- 17:27 (L41): ar-KAY-vee-ohs, Hexhaven, Echoverse, Strixhaven. 19:14: JAHD-zee. 20:26: uh-JAH-nee. 21:22: Pewter. 25:06: OH-krun. 25:57.6: Garruk (recognizer heard "garret"). 27:39: EM-ruh-kool. 30:11: Silmot's Crossing. 30:42 (L72): teh-FAIR-ee ah-KOH-suh, zhal-FEER.
- 23:28–23:35 (L54): "I'm every time you feel curious… I'm every time you're unafraid": possible stutter flagged by studio ASR.
- 0:44 (L4): "to the final part" (one decoder heard "the the").
- 21:47: the Last and First Light loop seam (loop-point choice).

## Ad spacing (actual audio; no breaks added)
- Segments **14:57 | 16:44**, both over the 12-minute max.
- Suggested: after **line 18 (≈7:07)**, which is the Vryn → Ravnica music-up and song change (natural); and after **line 54 (≈23:36)**, which is mid-scene. The "Unafraid" chapter start at 24:01.5 is the nearest natural seam.

## New tool gaps (render pass)
7. **Automation on loop pieces uses the shared clock offset.** After a timing op moves a loop piece (clip 85), its `mix.clock.offset` stays at the old value. Automation written "on the clip's own clock (0 = where it starts)", as the docs say, is silently ignored (the v3 branch rendered no dips). Values had to be offset + own time. Either the docs or the behaviour is wrong, and timing ops should re-base the clock and splice.
8. **Bed loops don't avoid silent tails.** "in" with no "out" loops at the file's end, including a 30 s near-silent decay and digital silence. Auto-trimming trailing near-silence before the loop seam, or a warning, would prevent it.
9. **`match`/level auto for un-ducked music-ups** still needs hand work: the quiet track openings (Signal to Noise, Last and First Light) came in at −4 to −6 LU. A "music-up level" (LU vs speech for un-ducked gaps) would fix that.
10. **No master gain op.** Headroom needed 88 per-clip gain ops. A master/bus gain (or pre-master headroom in render) would replace that.
11. **Client hangs:** two `get_episode` calls hung past 3 min during generation; I dropped the client timeout to 90 s.
12. **check_episode_lines is slow** (~4 lines/min, ~18 min for 74 lines) and base.en raises false repeats/drops; a larger model option would cut the by-ear list.
