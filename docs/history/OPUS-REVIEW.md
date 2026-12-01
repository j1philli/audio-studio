# Opus project review — 2026-11-16

Claude Opus 5.5 reviewed the first-party project in two read-only passes. No paid
provider calls were made. Vendored/generated code and private runtime files were
excluded. The second pass read the complete native view and test contracts, all
service tests, source, tools, deployment configuration and documentation. The
unchanged Swift modules were covered by the first pass.

## Release dispositions

The first review found four P2 issues. All four were fixed and the second Opus
pass confirmed the fixes: split-clip replacement now refuses orphaned pieces;
failed lines can receive replacement takes and held siblings can resume; polling
and downloads retry without repeating paid submissions; reviews use device-scoped
note and timeline keys with legacy migration.

The second review found one additional P2: an indefinitely pending Fish task could
starve the queue. The parent implementation now schedules pending polls, orders
eligible jobs by their next attempt, and bounds polling at 30 minutes. The retained
task ID can be resumed without a new submission. A regression test verifies two
pending lines both get submitted, then time out and resume without extra payment.
This final small fix was tested by the parent and was not re-reviewed by Opus.

Other fixes include reconciling lost retake replies on refresh, original-take labels,
same-preview restart, fresh timing fields after adoption, instruction reservation,
production request-key namespace protection, successful-poll retry reset, and
deployment tool discovery checks. Parent verification passes 38 tests (231 assertions)
and 13 macOS interactions; authenticated REST/MCP resume and legacy migration now
have regression coverage beyond the tests seen by the reviewer.

Remaining lower-priority items: native recovery controls (MCP/REST currently provide
recovery); attaching an existing Fish-history result to an uncertain submission;
distinguishing definite provider rejection from an unknown submission outcome;
serializing project/review writes across all mutation channels; pagination and
large-library performance. Older app builds share the legacy review bucket and
should be upgraded before reviewing on multiple devices. Retained/held reservations
are deliberately not refunded automatically.

Live Fish billing, OAuth/provider behavior, physical-iPhone playback and long-session
performance are not validated by simulated-provider tests. The 2× UTF-8-byte
reservation model remains a conservative trial estimate rather than measured billing.
Final iPhone verification passes all 13 interactions, all 15 largest-text screens,
and scroll physics like UIKit. The earlier SDK bounce finding did not recur. Frame
timing remains unjudged on a busy Mac; see VALIDATION.md.

## First review (verbatim)

+I found no P1 issues: no confirmed credit overspend or duplicate charge, no authentication bypass, and no secret exposure. I found four P2 defects and four P3 defects. Two P2s are in the new take workflow: one silently corrupts the audio, and one blocks recovery from failed lines. The other two P2s were already in the background worker and the review sync.

## P2 — verified defects

**1. Using a take on a split clip leaves the old performance's tail in the mix.**
- **Where:** `studio/takes.ts:18-21`, `studio/model.ts:107-115`, `studio/workspace.ts:14`
- **Trigger:** Split episode clip `1` (both halves keep asset `1`, so both show "Compare performance takes"), then choose a retake for either half.
- **Impact:** That half becomes the full new take. The continuation clip still plays the rest of the old take, so the export has both (overlapping, or back to back with ripple on). There's no warning. The demo clip `1` has the same problem after a split.
- **Fix:** In `replaceTake`, find other clips that share the replaced asset. Either remove or replace them together, or refuse with a clear message. Alternatively, only offer takes when the clip is the only one using that asset.

**2. A failed or needs-review line can never be retaken, and held lines never resume.**
- **Where:** `service/takes.ts:39` requires `line.status==='succeeded'`. `service/worker.ts:39-42` marks siblings `held`, and nothing in the code ever re-queues them. `generate` (`service/production.ts:91`) only runs on drafts.
- **Trigger:** One line ends `failed` (for example a CDN 5xx during download) or `needs_review`.
- **Impact:** The episode is stuck for good. The retake feature, which is the natural way to recover, is refused. The only way out is a new draft, which charges for every line again. This contradicts the README's "inspect before retrying" guidance, because there is no retry to use.
- **Fix:** Allow `request` when the line is `failed`/`needs_review` (with the same key and cap checks). Adopting the new take then replaces the line. Add an explicit "release held lines" action (`held` → `queued`, still under the cap).

**3. A brief network error after Fish has accepted a job marks the paid job `failed` for good.**
- **Where:** `service/worker.ts:52-58` (waiting/get_speech), `65-68` (download), and catch block `112-118`
- **Trigger:** Any network error or 5xx while polling `get_speech`, or while downloading the audio after the result has been stored.
- **Impact:** The credits are spent, but the job is never polled or downloaded again, even though the task ID and audio URL are kept. Combined with #2, the line is lost.
- **Fix:** In those two states, keep the status (`waiting`/`downloading`), record the error, and retry with backoff and a maximum number of attempts. Only use `failed` for submission errors.

**4. Review notes and timelines from different devices or agents overwrite each other.**
- **Where:** `studio/app.ts:230` gives note IDs as `max+1` per device. `service/production.ts:119,122` stores them with `INSERT OR REPLACE` keyed on `(episode, note)` and `(episode, revision)`.
- **Trigger:** Two devices review the same episode. Each creates note `1` (and they may also share a local revision number), then each sends notes.
- **Impact:** The second send silently replaces the first device's notes and timeline. The new take features explicitly cover several devices and agents, so this now matters.
- **Fix:** Use client-scoped IDs (`${clientId}:${n}`) for notes and for review keys, or add a client ID column to both keys.

## P3 — verified defects

**5. Repeating a retake with identical text and direction can do nothing.**
- **Where:** `studio/app.ts:99-103`
- **Trigger:** A lost reply leaves `pending` set. The user refreshes, sees the queued take, then asks for another take with the same text and direction.
- **Impact:** The old request key is reused, the server returns the existing take, and the UI still says "Retake queued". No new take is created.
- **Fix:** In `refreshTakes`/`mergeRemote`, clear `pending` once the server lists a take for that key (store the server take ID or key with it).

**6. Going back to the original performance labels it "Adopted performance" / "Take".**
- **Where:** `studio/workspace.ts:14` decides by `asset.id.includes('@')`. The demo original is always `demo@original` (`studio/takes.ts:15`), and a re-downloaded cloud original becomes `1@<originalJobId>`.
- **Fix:** Label by comparing the take ID to the original job ID (or `demo-original`) instead of looking for `@`.

**7. The production smoke check doesn't look for the new tools.**
- **Where:** `tools/check_production.ts:12`
- **Impact:** A deploy can pass while missing `list_line_takes`, `request_line_retake` or `adopt_line_take`.
- **Fix:** Add the three names to the list.

**8. The new files aren't in git yet.**
- `service/takes.ts`, `studio/takes.ts`, `studio/take-fixture.json`, `studio/assets/maya-alternate.wav`, the two take tests and `tools/make_take_fixture.py` are untracked.
- Several changed files (production, server, app, model, contract) are newer than their staged copies.
- Deploys bundle from the working tree, so they're fine. Committing only what's staged would leave out this whole milestone. Run `git add` on these before any commit.

## Uncertain risks (not verified)

- **Replaying the same preview may not restart.** At `studio/app.contract` around line 541, the start position is only reset on `loadedmetadata`. Replaying the same take (especially the demo original, which stops at `previewEnd` partway through the file) may play nothing or resume midway. Resetting the start position in `previewCandidate` would remove the doubt. I haven't run this in the app.
- **Retake reservations may be too low on some Fish models.** When the model supports instructions, `service/takes.ts:47` sends direction and personality as `instructions`, but the reservation only counts the bytes of the text. If Fish bills for instructions, the conservative cap is too low. Live billing is unverified.
- **Lines that were never submitted still use up the credit cap.** Lines left `held` keep their reservation forever, because `Store.used` adds up every job. This errs on the safe side, but it shrinks the 10,000-credit trial over time.

## Checks run

- `bun test service`: **28 pass, 0 fail, 183 assertions**. This includes the new concurrency test.
- `tsc --noEmit` on the project config: clean. The project config leaves out `studio/app.ts`, `studio/takes.ts` and `studio/workspace.ts`, so I also type-checked `studio/app.ts` (which pulls in the other two) plus `native-takes.test.ts` against the generated contract types in a temporary config. Also clean, so I found no mismatch between the app code and the contract.
- Read in full: all `service/*.ts` source files, the two new take test files (other test files only by name), `studio/*.ts`, the contract and test contract diffs, `app.json`, `app.tamber`, both Swift modules, the Dockerfile, the deploy configs and the tools scripts. README and VALIDATION.md were read only for the take and validation claims.

## Coverage limits

- I didn't build or drive the native apps, so the contract UI behaviour and native audio are reviewed from the code only.
- I didn't read `app.contract` in full, only the parts this milestone changed.
- I made no live calls to Fish or Coolify, and I didn't read `.runtime`.

## Second review (verbatim)

# Opus review report: Audio Studio, whole project (read-only)

**Result:** I found one confirmed P2 (a single slow Fish task can stall the whole queue). The fixes for the four earlier P2s hold up. The remaining items are P3 or uncertain.

## What I read and ran
- **Read in full:** `studio/app.contract` (1,200 lines), `studio/app.test.contract`, and all 11 `service/*.test.ts` files. Also every first-party source file: `service/*.ts`, `console.html`, `studio/{app,model,takes,production,script,workspace}.ts`, the new `studio/takes.ts` and `service/takes.ts`, plus `tools/*`, `deploy/*`, the Dockerfile, README and VALIDATION, and the git diffs of all modified files.
- **Not re-read:** the Swift sources, which have not changed since the last review, and anything vendored or generated.
- **Ran:** `bun test service` gives **33 pass, 201 assertions**. That was on the system Bun 1.3.7, not the pinned 1.4.2.
- **Repro script:** I ran a throwaway script against the real modules from `/tmp` (since deleted), using fake Fish responses. Nothing paid was called and no repo files changed.
- **Not run:** contract compile, native builds and Exact tests. I did no Fish or iPhone hardware validation, and nothing here implies it.

## Verified P2

**P2-1. A Fish task that stays "processing" blocks the whole service queue, with no timeout.**
- **Where:** `service/worker.ts:34-38` and `:102-108`.
- **Cause:** The worker always takes the oldest eligible job (`next_attempt<=now ORDER BY created LIMIT 1`). When a poll returns `pending/processing/queued/running`, the job is updated to `waiting` but `next_attempt` is not moved forward. So the next tick picks the same job again.
- **Repro:** I queued job A and then job B. A's `text_to_speech` returns a `task_id`, and `get_speech` keeps returning `{status:'processing'}`. After 20 ticks: `A waiting, B queued, paid 1, polls 19`. B is never submitted.
- **Impact:**
  - If Fish works asynchronously, episode lines are generated one at a time instead of overlapping.
  - A task that never finishes blocks every later episode line and retake permanently.
  - There is no maximum wait, so the job never becomes `failed`. `resume_episode` can't help because it only acts on `failed` and `held` lines.
  - The existing tests miss this because the fake provider finishes on the first poll (`integration.test.ts:28-34`, `recovery.test.ts:15`).
- **Fix direction:**
  - On a pending poll, set `next_attempt` to now plus a poll interval, so other jobs get a turn.
  - Add a maximum age for `waiting` that moves the job to `failed` while keeping its `task_id`. `resume` can then pick it up again.
  - Optionally reset `retry_count` after a successful poll (see P3-6).

## Earlier P2 fixes
| Earlier finding | Status | Evidence |
|---|---|---|
| Adopting a take on a split clip left the continuation playing | **Fixed** | `model.ts:110` rejects the replace if any piece with the same asset, speaker and base text carries the continuation suffix, from either side. Covered by `recovery.test.ts:42-46`. Removing the other pieces or duplicating to a new lane deliberately bypasses it, which matches the docs. |
| Failed or ambiguous lines and held siblings could not recover | **Fixed** | `takes.ts:35-36` allows a retake on `failed`, and on `needs_review` only with `confirmUncertain`. `production.ts:120-137` moves failed lines back to `waiting`/`downloading` only if a `task_id` or audio URL was kept, refuses while any line needs review, and requeues held lines. My repro: a failed line with a kept task plus a held sibling became `["waiting","queued"]`, episode `generating`. **But no committed test covers moving failed lines back, or the REST/MCP `resume` routes** (`server.ts:133`, `:224`). |
| Poll or download network errors failed permanently | **Fixed with a gap** | Backoff of 1, 2, 4, 8, 16 seconds (capped at 60), up to 5 tries, and never on `submitting` (`worker.ts:113-119`). Tested in `recovery.test.ts:11-20`. The pending-task stall in P2-1 is a separate problem. |
| Multi-device feedback overwrote each other | **Fixed for new clients** | v2 tables are keyed by `client` (`production.ts:20-23`). The native app sends `library.clientId` (`app.ts:214-217`). My repro confirmed the legacy-table migration is idempotent across two restarts, but no test covers it. Older app builds (AppDrop rev ≤4) send no `clientId`, so they still share and overwrite the `'legacy'` bucket. |

Smaller fixes I checked and found correct:
- `list` returns `requestKey`, and `mergeRemote` clears a pending request once its key appears (`takes.ts:25`, `studio/takes.ts:44`).
- The original take carries its identity flag.
- The smoke check now lists the retake tools (`check_production.ts:11`).
- Previewing the same candidate again seeks back to the start (`app.contract:557-559`).
- Timing fields reset when the selected clip's identity changes (`app.contract:274, 299-304`). That is exercised by the `source-out == 4.577875` assertion at `app.test.contract:204`.
- **Credit reservation:** `store.ts:45` adds `instructions` to the byte count. `planScript` (`script.ts:36`) adds a personality allowance for every line, so it is at least the sum of the actual reservations. The retake quote (`app.ts:78`) is at least the server's reservation in both branches (instructions supported, or inline tags only). Any underestimate is still caught by the transactional `enqueue` check.

## Cloud conflict checks, local history, credit cap and idempotency
- **Cloud conflict checks are correct.**
  - `adopt` checks the revision inside a transaction, and re-adopting the current take is idempotent (`takes.ts:58-73`).
  - Concurrent `generate` calls re-check `draft` inside the transaction (`production.ts:110`).
  - Retake-key races are checked again inside the transaction (`takes.ts:50-51`, test at `takes.test.ts:49`).
  - Show saves check the revision.
- **Local history:** take adoption goes through the `saved` queue and checks the revision again after the download (`app.ts:121-123`). Undo is exact (`native-takes.test.ts:24-25`).

## Lower severity (P3), verified in code
1. **Other callers can claim the internal request-key prefixes.**
   - **Where:** `generate_trial` and `/v1/jobs` accept any `requestKey` (`server.ts:48-58`, `:258-265`).
   - **Repro:** I enqueued `episode:<id>:1` with different text. `generate` then linked that job to line 1, and its `args.text` was `"unrelated words"` (`store.ts:40` returns the existing job without comparing args).
   - **Impact:** It also affects the worker's held logic (`worker.ts:40`) and `originalJobId`. Only someone holding the token can trigger it.
   - **Fix:** Reject `episode:` and `retake:` prefixes on the trial path.
2. **A Fish tool error (`isError`) on submission is treated as an unknown outcome.**
   - **Where:** `worker.ts:52-53` with `fish.ts:117`.
   - **Impact:** A definite rejection, such as a bad voice ID or no credits, becomes `needs_review`. That holds the whole episode and forces a `confirmUncertain` paid retake.
   - **Related:** A crash between `update(...,{result})` and the next status write also ends in `needs_review` even though the result was kept. The crash window is tiny.
3. **No way to resolve a `needs_review` line after checking Fish history.**
   - **Impact:** `resume` refuses while any line needs review (`production.ts:132`). There is no tool to mark the line as checked or attach the existing result, so the only way forward is a second paid generation. It also blocks free recovery of other failed lines in the same episode.
4. **The native app can't repair failed or uncertain episodes.**
   - **Where:** `openProduction` needs `ready_for_review` (`app.ts:185`), and `requestRetake` never sends `confirmUncertain`.
   - **Impact:** Recovery is MCP-only. The docs imply this but don't say so plainly.
5. **Lost reply, then edited text, means two paid retakes.**
   - **Where:** `app.ts:101-102`. Editing the text before retrying mints a new key while the first request may already be queued.
   - **Impact:** It is documented as a deliberate new request, but the UI gives no warning that one may already be queued.
6. **`retry_count` is never reset after a successful poll.**
   - **Impact:** Poll and download errors share a lifetime limit of 5 (`worker.ts:116`). It can be recovered with `resume`.
7. **Project-file writes outside the `saved` queue aren't serialized.**
   - **Where:** `openProduction`, `openSession` and `download` call `archiveSession`/`saveDocument` through other mutations (`app.ts:183, 201, 208, 289-290`), with no lock on `project.json`. An in-flight `edit()` could interleave.
   - **Impact:** Unlikely in practice because the controls are on different screens, but there is no guard. Same for unlocked `addMarker` IDs (`app.ts:232-235`).
8. **Growth and efficiency.**
   - `/v1/status` and `trial_status` return every job (`store.ts:91-97`).
   - `list()` runs `episode()` on every episode, with about three queries per line (`production.ts:77-80, 92`).
   - Loading a cloud cast repeatedly creates another local show each time (`studio/production.ts:57-61`).
9. **Stale docs.**
   - `console.html:3` and the `app.contract` "reservation" footnote still say twice the text bytes only. Instructions and personality are now counted too.
   - VALIDATION's retake section still says final review findings will follow.

## Uncertain or untested limits
- **Credits:** "Credits" equal to 2 × UTF-8 bytes of text plus instructions is an unverified model of Fish billing. Schema-default arguments and other cost-affecting arguments (for example model or format in `generate_trial`) are not priced.
- **Connect Fish host check:** `fishConnection` requires the host to be exactly `fish.audio` (`app.ts:174`). That matches the earlier live check by `open_fish_signin.py`, but any change on Fish's side would break native Connect.
- **Origin header:** If the native fetch runtime sends an `Origin` header, the server's Origin check (`server.ts:65`) would reject it with 403. Tests send no Origin. This hasn't been checked on a device.
- **Download size and host:** Audio downloads take any HTTPS host from the Fish response with no size limit (`worker.ts:63-72`).
- **Test quality:**
  - The recovery tests set statuses by hand with `store.update` instead of letting the worker produce them.
  - There are no tests for: moving failed lines back on resume, the REST/MCP resume routes, the legacy-table migration, async pending tasks, the key-prefix collision, or contract-level replay of the same preview.
  - All Fish responses are simulated.
- **Not validated:** live Fish consent and generation, physical-iPhone playback, long-session performance, and the native contract suites (not re-run here).
