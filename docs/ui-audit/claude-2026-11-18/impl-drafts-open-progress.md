# Drafts delete, open progress, and retrying dropped connections (2026-11-19)

Clone: `~/.t3/scratch/as-repro` (tree `e074d910`, no git). Nothing was changed in `studio/modules/apple/*`,
`members-timeline.contract` or the transport.

The owner reported three problems:
- "I can't seem to delete draft episodes."
- Tapping a large cloud episode "doesn't open anything".
- On the phone, opening "Jace Beleren, Part 2" showed `TypeError: Failed to fetch — The network
  connection was lost.` even though its audio was already cached. This was the coordinator's top
  priority.

## 0. Dropped connections: retry, then a human message (top priority)

### Cause
On iOS a failed request comes back as `TypeError: Failed to fetch — <NSError localizedDescription>`.
The text is built in `ibex2/src/transport/darwin_http.mm`. Error -1005 is "The network connection was
lost.", which typically means a pooled connection the CDN had already closed.

Two open-path requests surfaced that text raw, without `unreachable()`:
- The `syncHttp` http function (`app-service.ts`). It does the first open request,
  `GET /v1/sync/episodes/<id>` in `openPublishedEpisode`, plus the branch and music metadata reads
  and the part downloads.
- `downloadRecording` (`recording-download.ts`), once per speech line.

`openProduction` also re-downloaded every speech line on every open, whether or not it was cached.
So a re-open made 68 or more fresh requests, and each one was another chance to hit -1005. That is
why "cached" did not help.

### Retry policy (`studio/net-retry.ts`)
- **Attempts:** 3 in total, waiting 0.5 s and then 1.5 s (`retryTiming.delays`; tests shorten it).
- **Retried (transient):** messages naming a lost, reset, closed or refused connection, timed out,
  network changed or down, not connected or offline, could not connect, or a hostname/DNS failure.
  A bare `Failed to fetch` with no stated cause is also retried, because a localized iOS description
  will not match the English words.
- **Never retried:** redirect, byte limit, TLS or certificate, not allowed or grant, invalid,
  cancelled or `AbortError`. Also any request whose own `signal` has aborted.
- **Where it applies:**
  - `api()`/`dated()` (`app-service.ts`): every GET. The reply body is read inside the attempt, so a
    connection lost mid-reply is retried too.
  - POSTs: only `POST /v1/episodes` with a `requestKey` is retried. I checked
    `service/production.ts` `submitDraft`: a repeated key returns the same episode. Every other POST
    is sent once. A test covers `deleteCloudEpisode`.
  - `syncHttp`'s http: GET/HEAD/OPTIONS only. That covers sync metadata, branches and audio parts.
    Each part retry rewrites only that part, and `plan.present` skips finished parts on a later open.
    Uploads, publish and resolve are sent once.
  - `downloadRecording`: the GET of an immutable recording. The staging file is rewritten on retry.
  - The GETs in `openProduction`: the manifest goes through `api`, the published-edit page through
    `syncHttp`, recordings through `downloadRecording`, and music through `downloadAudioFiles`.
- **Final failure:** after the last attempt, each helper throws `unreachable(endpoint, e)`. On the
  phone the text reads "Couldn’t reach audio.j1philli.gg. Check the address and your connection,
  then try again. (Details: TypeError: Failed to fetch — The network connection was lost.)".
  The raw `TypeError:` text no longer reaches the open card.
- **Re-opens skip cached lines:** `openProduction` no longer fetches a line whose
  `app:/data/<jobId>.wav` is already on the device (`localMediaAvailable`). That is safe because a
  recording is renamed into place only after `verifyDownload`, so it is always a whole, verified file.
  Music already skipped present files by hash.

## 1. Delete local drafts

- **Data:**
  - `deleteDraft(library, show, id)` in `studio/production.ts`, exposed as the `deleteDraft([show,
    draft, stamp])` source in `sources-production.ts` via `changeLibrary`.
  - It runs `stash` first, so the active draft is in its list, then removes the draft.
  - If the deleted draft was the show's selected draft, `selectedDrafts[show]` moves to the most
    recent remaining draft, or is cleared if none remain.
  - If it was the active `library.draft`, which the library requires, the library continues with
    that show's most recent other draft. Failing that, it moves to another show's selected draft.
    Only when no draft is left anywhere does it start a `fresh()` "Untitled episode".
    `chooseLocalShow` already starts a fresh draft lazily for a show with none, so an empty show
    is valid.
  - An unknown draft is refused with "This draft is no longer on this device."
  - A prepared draft (`episodeId` set) is removed locally only. `library.episodes` is untouched, so
    the cloud row stays in Episodes.
- **View:**
  - Show › Drafts rows are `row delete=askDeleteDraft(…) contextmenu=aimDraft(…)`, with a
    `draft-row-menu` popover ("Delete draft…") and a `delete-draft` alert. Delete is red, and Cancel
    is offered.
  - Library search ("Episodes & drafts") draft rows get the same. "Continue editing" never lists
    drafts (`current` is false for them), so nothing was needed there.
  - The menu and alert are a `DraftDeletion` component in `library-ui.contract`. Its ids use
    `componentControl`, so a background route's copy never answers `showModal("delete-draft")`.
  - A refusal shows as `draft-delete-error`.
- **Alert wording:**
  - Title: "Delete draft “X”?".
  - Body: "Its script on this device is removed. The show’s cast and voices stay." For a prepared
    draft it adds "…and the episode already sent to the cloud stays in the show."
  - This is a deliberate change from the brief's "script and cast choices are removed". The cast
    belongs to the show (`LocalShow.cast`), and deleting a draft does not touch it.

## 2. Slow opens are visible

- **Progress model (`studio/open-progress.ts`):**
  - Kept in memory per window, keyed by episode id, like the activation scope.
  - `openProduction` calls `trackOpen` and reports phases in order:
    - `checking`
    - `downloading`, with done and total bytes
    - `preparing`
    - then the entry is removed on success.
  - **Total:** each cued bed's `music[].audio.bytes`, plus each line sized from its duration. Lines
    are 24 kHz mono PCM16 WAV (`service/media.ts`), which is 48,000 B/s plus a 44-byte header. The
    manifest carries no line byte sizes. Adding `bytes` to the manifest's lines would make the total
    exact; that is a possible service follow-up.
  - **Counting:** music parts are counted as they land, then reconciled to `audio.bytes` after
    assembly. Lines count once each, whether downloaded or already present.
  - The published-edit path (`openPublishedEpisode`) reports its branch media the same way.
- **Resource:** `openProgress` (`members-production.contract`).
  - It is refreshed every second while `pending(episodeOpened)`, and again when the reply lands.
  - Rows get `opens=openProgress.items.filter(o => o.id == item.episodeId)`.
  - `EpisodeLibraryRow` then shows the label in place of its subtitle, with a determinate progress
    bar (or an indeterminate one while checking), and the warning colour on failure.
  - The labels:
    - "Opening · checking the episode…"
    - "Downloading audio · 312 of 570 MB"
    - "Preparing editor…"
    - "Downloaded · tap to open"
    - "Partly downloaded · 312 of 570 MB · tap to resume"
    - "Couldn’t open · tap to try again"
- **Leaving:**
  - When newer navigation supersedes an opening, `activationReply` marks the reply
    `superseded: true` (new `RouteOpen.superseded`), and `openedError` hides it.
  - Downloads were never cancelled. The row now says "Downloaded · tap to open", or "Partly
    downloaded …" if it was left mid-way.
  - A second tap re-uses every file: a manifest GET, and no audio or part requests.
- **Double tap:** `openEpisode` ignores a tap on the same episode while it is still opening (the
  `openingEpisode` state), so the downloads are never started twice.
- **Errors:** a failed open shows on the row ("Couldn’t open · tap to try again") and in the
  existing open card, which now carries the mapped message.

## Tests
- **`studio/tests/draft-delete.test.ts`** (7 tests):
  - deleting a non-active draft
  - deleting the active draft, which switches to the next most recent
  - a show's last draft, which switches show, and the last draft anywhere, which starts a fresh
    draft and advances `nextDraft`
  - another show's selection
  - a prepared draft, where the cloud row stays and `draftId` clears
  - refusal of a draft that is already gone
  - persistence through the `deleteDraft` source
- **`studio/tests/open-progress.test.ts`** (6 tests). Mocked `fetch` and native module; a manifest
  with 2 lines and a 300 MB bed in 2 parts:
  - Progress mid-download reads "Downloading audio · 1.0 of 301 MB". After a newer navigation scope
    the reply is `superseded` and the row reads "Downloaded · tap to open", with the files retained.
    A re-open succeeds with 0 audio and 0 part requests.
  - A connection lost once on the manifest, a line and a part: the open still succeeds.
  - A persistent loss: 3 attempts, then the mapped `Couldn’t reach service.test… (Details: TypeError:
    …)` message, and the row shows the failure.
  - A POST without a key is sent once.
  - Transient and permanent errors are classified correctly, and the labels read as above.
- **`studio/drafts.test.contract`** (native):
  - Swipe Delete, then Cancel keeps the draft; swipe Delete, then Delete removes it.
  - Long press, then "Delete draft…", then Delete.
  - The last draft leaves a fresh one (`draftId` 3).
  - Library search offers the same.
  - It fails on the web host only because the web storage has no `flock`, which every library write
    needs. The existing library-writing tests have the same limit.
- **Progress is tested in Bun, not in a `.test.contract`.** The contract runner can only *fail* a
  fetch (`fail fetch`); it cannot answer one with a manifest. So the progress, retention and re-open
  checks run against the data module with a mocked service, as the existing open tests
  (`activation-intent.test.ts`, `recording-download.test.ts`) do.

## Gates
- `contract build`: clean (the 2 baseline `tamber-unreachable` warnings).
- `tools/check.sh`: ok, 564 pass (baseline 551, plus 13 new). `tsc` is clean. Biome ran on the
  changed `.ts` files only.
- macOS native contract tests, run under `/tmp/audio-studio-mac.lock`:
  - `drafts.test.contract`: 2/2.
  - Regression runs: `experience` 13 passed (2 iOS-only skipped), `activation-intent` 1,
    `navigation-model` 9, `app` 26.
- Not run: the iOS simulator, and the owner's phone. The -1005 retry is covered by the Bun tests;
  confirming it on the phone needs the owner's build.
