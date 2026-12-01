# W11: sentence retakes, music upload tolerance, deleting episodes, agent review notes

Round 2 feedback (`run-report.md`) items covered here:

- "Weird or broken" #3: music upload locks a hash on a duration typo.
- "Weird or broken" #10: test clutter, and no delete tool.
- Gap-list rows:
  - "Patch one sentence inside a paragraph at the same onset, leftover as true silence"
  - "Cut a sentence (Secretist)"
  - "Before/after review clips, notes" (agents can't write notes)

Not in scope, and left untouched for a parallel change: `adopt_line_take` access and `get_take_response`. The tool descriptions of `list_line_takes`, `request_line_retake` and `adopt_line_take` are unchanged. `request_line_retake` only gained new optional input fields.

## #7 Span (sentence) retakes: `request_line_retake`

New optional fields:

| Field | Meaning |
|---|---|
| `range: {startChar, endChar}` | Replace only these characters of the **adopted** take's text. |
| `sentence: n` | Or replace sentence `n` (0-based) of that text. A bad index lists the sentences in the error. |
| `sourceStart`, `sourceEnd` | Seconds in the adopted take where the replaced span starts and ends. |

With a span, `text` is **only the new span**. `range` and `sentence` together are refused (`conflicting_arguments`).

**Timing.** The service first looks for word timings for the adopted take's recording. These come from a provider transcription (`queue_recording_transcription` of `…/<takeId>.wav`), using the newest complete one whose every chunk returned word intervals. The transcript's words must match the take's spoken words one to one, ignoring case, punctuation and delivery tags. The span's onset is then the first word's start and its offset the last word's end. Without matching timings the agent must pass `sourceStart`/`sourceEnd`, or the call is refused with `timing_required`. Today almost no takes have word timings, because transcription is paid and off by default.

**Generation and cost.** Fish receives only the span text, plus any inline direction tags. The reservation and the dry-run quote therefore cover only the span bytes (+16). Span retakes are Fish-only (`unsupported` otherwise).

**Splice** (`service/splice.ts`, run by the worker through `Takes.finishAudio` before the take is published):

- Output = adopted take `[0, onset)` + new span + digital silence + adopted take `[offset, end)`.
- The span starts at the **same onset** (sample-exact, same rate and format, never resampled or stretched).
- If the span is shorter, the rest of the replaced time is **zeros**, never copied audio. If it is longer, the tail moves later.
- The take's metadata (duration, 480-bucket peaks) is recomputed exactly as `tools/audio_metadata.py` does.

**Result.** The result is an ordinary take:

- Its text is the full line with the span replaced.
- `list_line_takes` shows it with `splice: {baseTakeId, startChar, endChar, sourceStart, sourceEnd, spanText, timing}`.
- The app's existing take panel auditions it A/B against the current take, and adopting it works like any take, for free.
- Retries with the same `requestKey` and the same span spec replay. Different content is refused.

Stored in `take_splices` (migration v6).

**Cutting a sentence.** `propose_sync_edits` gained `{kind: "split", clip, at}` (timeline seconds, ≥ 0.05 s inside the clip), backed by the editor's existing `splitClip`. To cut a sentence:

1. Split at the sentence's start, and split the right-hand piece at its end.
2. Remove the middle piece.
3. Move the tail earlier with a `timing` op.

Within one call, a right-hand piece is named 1 + the largest numeric clip id at that point. The saved branch may renumber new pieces, so read it back with `get_sync_version`. The split op is in the shared proposal schema, and the app's proposal list labels it "Split at …". `create_edit_proposal`'s advertised input is unchanged.

## #9 Music import tolerance: `begin_sync_audio_upload` / `finish`

- `duration` is **PCM frames ÷ sample rate**. This is now in the tool description, the field description, the README and `w4-cues-music.md`.
- `begin` and `finish` accept a declared duration within **±max(1/44100 s, 0.001 s) = ±0.001 s** (`DURATION_TOLERANCE`). `finish` stores the **measured** duration. The run report's 234.004 vs 234.0037 now verifies.
- A `finish` that still mismatches names both durations and the fix.
- **Corrected re-begin** of an unfinished hash replaces the pending manifest.
  - A duration-only fix keeps the uploaded parts (same generation).
  - Changed bytes or parts start a new generation; old parts can't publish, and quota is re-charged at the new size.
  - Allowed for the owner, for the credential that began the upload, or for anyone after its claim lapsed (swept). Another credential's in-progress upload, and the shared unnamed-agent bucket, still get "identity was reused".
- **Finished audio is immutable.** Re-registering the identical file (same bytes and parts, duration within tolerance) is idempotent and returns its status. Any other metadata is refused and the error names the measured duration.
- `assertReady`, `registerFile` and `repair` use the same tolerance.

## #10 Deleting episodes

**MCP `delete_episode {episodeId, expectedRevision?}`** (generate scope, resource-scoped):

- **Own episodes only.** `prepare_episode` called by an agent now records its connection (`episode_creators`). Any other episode is refused with `not_creator`; the owner deletes those in the app. Episodes prepared before W11 have no creator, so only the owner can delete them. That includes the three ZZ test episodes.
- **Busy refusal.** The call is refused with `episode_busy` (409, listing ids) when any of the following hold:
  - a line or take is `submitting`, `waiting`, `downloading` or `needs_review` (uncertain and reserved);
  - an OpenAI/xAI line is queued;
  - a provider task for the episode is not `completed`, `cancelled` or `rejected`.

  The message says to cancel queued provider tasks (`cancel_provider_task`) or wait.
- **Releases unused reservations.** Lines that were `queued` or `held` but never submitted become `cancelled` with a charge of 0, which frees their Fish reservation. The worker re-checks a job's status after quoting, so a line cancelled mid-quote is never submitted.
- **Soft delete.**
  - An `episode_tombstones` row records when, who and which jobs were released.
  - The episode leaves `list_episodes` and `/v1/library`. Every other call answers `episode_deleted` (404), except `get_agent_activity`, which still reads its log.
  - Nothing is removed: script, takes, jobs, receipts and activity all stay. An `episode_deleted` activity event is added.
  - Repeating the call replays (`replayed: true`). A wrong `expectedRevision` is a conflict.
- Owner HTTP: `POST /v1/episodes/:id/delete {expectedRevision?}` and `GET /v1/episodes/deleted` (audit list).

**App.** In a show's Episodes list, each cloud episode row can be deleted in two ways:

- **Long press** (right click on the Mac): menu → **Delete episode…**
- **Swipe**: **Delete**.

Both open an alert, "Delete “title”?", with Delete and Cancel buttons. On success the episode leaves the list. A refusal, such as a running line, shows in place under the list. A copy already downloaded to the device stays until removed in Storage, and the alert says so. This is how the owner removes the three ZZ test episodes (`b85a4825…`, `f3d48965…`, `a59d012e…`). The changes are in `members-cleanup.contract`, the `show` route in `app.contract`, and `deleteCloudEpisode` in `sources-production.ts`.

## Agent review notes: `add_review_note`

`add_review_note {episodeId | versionId, at, end?, kind: fix|keep|note, comment, lineId?, requestKey?}`

- **Scope and targets.**
  - Requires the propose scope and is resource-scoped. The episode is checked, and the version's episode is checked too, so out-of-show targets get `out_of_scope`.
  - Exactly one of `episodeId` or `versionId` is required (`invalid_target`). A version resolves to its episode.
  - `end` must be ≥ `at` (`invalid_range`), and `lineId` must exist (`unknown_line`).
- **Storage and retries.** Notes are stored in `agent_review_notes` with the connection's id and label. Each one adds a `review_note_added` activity event. The limit is 1,000 per episode. A repeated `requestKey` replays, and the same key with different content is refused (`request_key_reused`).
- **App.** The episode's Review section gets a **From agents** section (`AgentNoteRow`). Each row shows the comment, then "Podbot · Fix · 0:02–0:04". Tapping a row plays from that point. Swiping dismisses the note, which hides it; the service keeps it.
- **Owner HTTP.** `GET /v1/episodes/:id/agent-notes[?dismissed=1]` and `POST /v1/episodes/:id/agent-notes/:note/dismiss`.

## Schema

Migration **v6** adds `episode_creators`, `episode_tombstones`, `take_splices` and `agent_review_notes`. `migrations.test.ts` covers the upgrade.

## Tests

| Area | Test | What it covers |
|---|---|---|
| Span retakes | `service/span-retake.test.ts` (fixture Fish) | Only the span bytes are reserved and sent. The splice is sample-checked: identical head, span at the same onset, zeros up to the old offset, identical tail at the same position. Duration and text, replay, conflicting content, then free adoption. Word-timing derivation through MCP (also past `[direction]`/`<slow>` tags, which are blanked before matching words), and `timing_required` without it. A longer span pushes the tail later. Sentence splitting. |
| Cutting a sentence | `service/sync-api.test.ts` | Split, split, remove, timing through MCP `propose_sync_edits`; the branch is retained and the head unchanged. |
| Upload tolerance | `service/sync-audio.test.ts` | 234.004 vs 234.0037 verifies and stores the measured value. Idempotent re-register of a finished file. Finished metadata stays immutable. A wrong duration fails, then a same-credential re-begin keeps its parts while another credential is refused. Changed parts start a new generation with re-charged quota. |
| Deleting episodes | `service/episode-editing.test.ts` | Generate scope is required. Only the creating connection may delete (not another agent, not owner-made episodes). `waiting` and `needs_review` are refused, as is a queued provider task. `expectedRevision` is checked. Held and queued lines become cancelled with 0 charged, and Fish reserved returns to 0. The episode is hidden from lists, other calls answer `episode_deleted`, rows are kept, the activity event exists and is readable, and a repeat replays. The owner deletes through HTTP, and the audit list works. |
| Review notes | `service/episode-editing.test.ts` | Read-only credentials are refused. Out-of-scope episode and version targets are refused. The connection label is stored. Replay, key reuse, unknown line, missing target and bad range. Version targets work. The owner lists and dismisses notes, and activity events are recorded. |
| Resource scope | `service/resource-scope.test.ts` | Both new tools added. |
| MCP snapshots | `service/__snapshots__/mcp-registry.test.ts.snap` | Updated deliberately. Additions: the two tools and the four owner routes. Changes: the descriptions of `begin_sync_audio_upload` and `propose_sync_edits`, and `request_line_retake`'s new fields. No removals. |
| Native (macOS host, under the lock) | `tools/native_editing_fixture.ts macos` | Fixture service and Fish. ZZ test 1 is deleted by long press, ZZ test 3 by swipe (after a Cancel), and ZZ test 2 (a line in flight) is refused in place. Podbot's note shows in Review with its label and is dismissed by swipe. The service state is checked after. |

Results (2026-11-19):

- `tools/check.sh`: ok, **522 pass**, 0 fail. The baseline was 513; this adds 9 tests.
- `tools/native_editing_fixture.ts macos` (under `/tmp/audio-studio-mac.lock`): 1 passed. The service state after the run: ZZ test 1 and ZZ test 3 tombstoned by "Owner", ZZ test 2 kept, and the note dismissed. The fixture Fish was called once, to generate the fixture episode; there were 0 paid provider calls.
- iOS was not run.
