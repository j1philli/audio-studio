# Round 6 brief: six issues from the Jace 3 v4/v5 runs (design only)

Request from Pod Bot / Dev, Dec 1, 2026, via T3 Code. It was authorized by Josh in the Pod Bot chat on Nov 30: "Yea suggest your issues to dev for t3 and see what it suggests for fixes. Tell it to use a variety of different agents to work solutions."

Pod Bot asked for this to be filed as "round5-proposals". `round5/` already holds the Nov 22 ducking fix, so this round is filed as `round6/`.

**Design only: proposals, no implementation.**
- No code edits, commits or deploys, and no MCP schema bump.
- No Fish Audio, OpenAI TTS or xAI audio calls.
- Nothing ships until Josh says yes.

Context: the show already has pronunciation memory, owner picks applied at render, typography samples and `list_name_occurrences`. None of them looks at the tag structure around a name, and the speech-recognizer check cannot hear pauses.

The source run notes live on Pod Bot's box and are not in this repo:
- `/workspace/podcast/process/audio-studio-jace3-v4-run-2026-11-26.md`
- `/workspace/podcast/process/audio-studio-jace3-v5-run-2026-11-29.md`
- `/workspace/podcast/reviews/jace3-v4-name-pause-pattern-2026-11-29.md`

The evidence below is Pod Bot's summary of them.

---

## 1) [TOP] Pre-render markup lint
Before any credits are spent, flag:
- names lifted out of `<slow>` mid-line (`</slow>Name<slow>`);
- lines that start `Name<slow>`;
- dashed respellings (OO-gin, Bell-er-in).

Offer an auto-fix suggestion for each. Possessives, lists and nearby punctuation make the problem worse.

**Evidence:**
- Josh's v4 full listen left 103 notes: 83 with a comment, 20 empty. 41 of the 42 pause and flow notes were on lines that still had `<slow>` name lifts.
- Across the episode: 121 spoken lines, 85 still tagged, 66 with mid-line or leading lifts, 190 mid-line lift tokens, and 5 lines that start `Name<slow>` (L42, L49, L76, L83, L101).
- Vraska shows the typography isn't what causes the pause. It has an ordinary spelling, 48 mid-line lifts and 3 leading `Vraska<slow>` lines, and it was the name flagged most for pauses and flow.
- What made it worse:
  - Dashed forms (OO-gin, Bell-er-in).
  - Possessives. L113's markup `Ranna </slow>Bell-er-in's<slow> house` was heard with a 0.66 s comma break, as "Rana, Bellerin's house".
  - Punctuation right before or after a lift.
  - Name lists (L35, L71).
- Measured gaps of 0.46–0.98 s were common at lift seams.
- The habit began as lifting hard names out of a line-level `<slow>` so they wouldn't be drawn out. On Jace 3 it was also applied to ordinary names, which spread the pause problem across the episode.

## 2) [TOP] Stale respellings after a pick changes
When a respelling choice changes (for example OO-gin to OOgin), list every line or take, in this episode and in other episodes, that still uses the old form, so all of them get retaken.

**Evidence:**
- In v5, Ugin changed from OO-gin to OOgin and Beleren from Bell-er-in to Bellerin, with the old forms kept as alternates.
- Lines that weren't flagged kept the old dashed forms in the current audio:
  - Ugin as OO-gin on the lift lines L8 and L54.
  - Beleren as Bell-er-in on the lift lines L2, L3, L99, L104, L116 and L118, and on the already-unslowed L27 and L66.
- A related miss in v4: L71's take still said UhJahnee after the show pick had changed to AhJahnee, because L71 wasn't in the Ajani retake set.

## 3) Model-aware directions
On drama-3, six retakes were rejected because the model doesn't support the freeform direction field ("needs inline delivery tags"). Either translate a direction into inline tags, or expose model capabilities and validate against them up front.

**Evidence:**
- v5, Fish drama-3, Josh's voice. Six delivery lines (L18, L29, L34, L64, L95, L102) failed on the first request with "needs inline delivery tags". No credits were spent on them.
- They were retried with inline tags only:
  - L29 and L64: [conversational].
  - L34: [measured].
  - L102: [tender], plus `<soft>` on "Thank you, Captain."
  - L95 already had `<emphasis>Now</emphasis>`.
  - L18: a clean full take.
- All 44 takes then succeeded and were adopted.

## 4) Music loop restarts
The jumps at L72 and L79 were the music bed looping mid-line. Loop points should crossfade by default, or the loop should snap to a gap between lines.

**Evidence:**
- v5 traced the jumps to 0.25 s loop joins in the "Last and First Light" bed: clips 133→134 in the middle of L72, and 134→135 in the middle of L79, where the cue restarts at source 275.
- The fix after the fact was 6 s equal-power crossfades on those two joins (gain and mix only, no Fish spend).

## 5) Ad-break helper
Warn when a segment runs over the 12-minute cap (Jace 3's segment 1 is 12:36) and suggest a better seam. The show's rules: a break about every 10 minutes, and none in the last ~3 minutes.

**Evidence:**
- v5 runs 54:51.441.
- Mid-rolls after correcting the export anchors:

  | Mid-roll | Time | Where |
  |---|---|---|
  | 1 | 12:35.815 | 1.000 s before L27, in the music/ad gap after L26 |
  | 2 | 23:03.471 | before L47 |
  | 3 | 32:36.905 | before L66 |
  | 4 | 40:56.478 | before L82 |
  | 5 | 48:24.180 | at L105, where Happy Birthday starts, 6:27 from the end. The last 3 minutes start at 51:51. |

- Segments: 12:36, 10:28, 9:33, 8:20, 7:28, 6:27.
- The first segment is still slightly over the 12-minute cap. That predates this run and improved a little from v4's 12:37. None of mid-rolls 2–5 falls in the last ~3 minutes.
- `prepare_sync_episode` left the ad-break and chapter anchors at the old v3/v4 absolute times. It also had only four mid-rolls and warned that the first segment ran 12:42.
- The export labels, markers and YouTube chapters were corrected by hand. The in-studio player may still show the stale times.

## 6) Empty review notes
Josh's listen sessions leave many empty notes. Add a way to hide or bulk-dismiss notes with no comment.

**Evidence:**
- The v4 listen had 20 empty notes: 16 from listen rev 5 and 4 from rev 3.
- Josh already asked that these be ignored: "There may be a bunch of no comment flags, Just ignore those."
- A cluster of 11 empty flags landed around 40:35 on L80 (ids 70–80).
- The same pattern showed up on the v3 listen (ids 12–15 on L12).

---

**Asked for:** one recommended approach per issue. Each should cover:
- the design and where it lives (prepare_episode, a standalone tool, the player UI…);
- an auto-fix, where it applies;
- rough effort, risks and tests;
- the alternatives the agents considered, and why the recommendation won.
