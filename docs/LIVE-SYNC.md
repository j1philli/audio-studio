# Live sync: always up to date, in the background

Status: plan v1, 2026-12-10, on branch `t3/background-sync-modernization` (draft PR). Nothing deploys or installs
until Josh says. Design input: Opus (server feed), Fable (Exact wiring), Sol (adversarial correctness), Astra (delta
pulls and performance), Grok (UX), Neon (tests). Argon could not run: its quota is used up on both providers that offer it.

Josh: "Sometimes I go in there, look at something and think I am crazy because something is missing … I just have to
refresh." Goal: every screen is current without a refresh button, sync runs in the background, and the app never lags.

## What exists today (audit)

- **Server** (`service/`): no push channel at all (no SSE, WebSocket, long-poll or APNs). Every read is a whole
  snapshot, and nothing collects "something changed".
- **Apps** (one Exact data module, `studio/`, for Mac and iPhone): polls, and only for the open episode. This is the
  "something like that already" Josh remembered:
  - Episode edits sync on their own (`sync-auto.ts`): 3 s after an edit, then a 30 s poll.
  - Notes go up 3 s after a change; notes from other devices are polled every 5 s, all of them each time.
  - The listening place is polled every 5–10 s.
- **Never updates on its own** (the "am I crazy" cases): the library, show and episode lists (not even at launch),
  generation progress, agent proposals, new takes, cloud cast changes, the Versions list, background work, settings.
- **23 manual refresh controls.** The web console loads once.
- **Lag:** each poll cycle hashes and parses whole documents in the data module, and the UI thread waits on it. Most
  cycles find nothing.

## Design: poke, then pull

One live channel per device says **what** changed. The app then runs the pull it already has for that data, in the
background. **Conflict handling does not change.** Autosync keeps today's rebase/merge/Compare rules (`sync-auto.ts`,
`sync-rebase.ts`, the DEV-44 merge onto live); the channel only changes *when* a cycle runs.

### Server: change feed (`service/live.ts`, `GET /v1/events`, no schema change)

- **`store.live.publish(topic)`** at each write the apps show. Topics are plain strings, so the review queue's new
  data needs one `publish` and one subscriber, nothing else:
  - `library`, `show:<id>`, `settings`
  - `episode:<id>/sync`, `/notes`, `/listening`, `/takes`, `/proposals`, `/status` (generation, readiness, archive),
    `/review` (reserved for the review queue)
  - `provider-tasks`, `provider-task:<id>`
- **Emission points** (Opus): the domain choke points.
  - `CloudVersions` publish/choose/moveHead: every live move goes through them.
  - Agent edits and activity; take inserts and adoptions; notes; listening; show, draft and generate writes; archive.
  - Job status changes, but only real transitions, not the 5 s `waiting` rewrite.
  - The provider task journal.
  - MCP tools and background workers call the same instances, so agent and worker writes publish too.
  - A **route fallback** publishes a coarse topic after a successful non-GET owner route that published nothing, and
    logs the route, so a missed hook still pokes.
  - Reads that write (loudness measuring, context saves) never publish.
- **Batching:** publishes are staged and sent in a microtask, so after the outermost SQLite commit (bun:sqlite
  transactions are synchronous).
  - Deduplicated, and each topic goes out at most once a second (trailing edge), so a generation run is not hundreds of
    pokes.
  - Each change carries `self` when the subscriber's own paired device made it while its request was being answered.
    Work the request started that finishes later (a kicked worker, a provider task) is nobody's own, so it reaches the
    device that asked.
  - A stream whose client stops reading is ended after 256 unread frames; the client resumes from its cursor.
- **In memory, no migration:**
  - The latest `seq` per topic, bounded.
  - `epoch` is random per process start. A cursor from another epoch, from the future, or older than what is kept gets
    `reset`, which means "re-pull what you show".
  - Events are hints, never data, so losing them costs one catch-up pull.
- **SSE stream:** `hello {epoch, seq}` (the high-water mark), then the replay or `reset`, then live batches.
  - Replay and registration happen in one synchronous step, so no change is lost or sent twice.
  - `: keep-alive` every 20 s, under Bun's 120 s idle limit and Cloudflare's 100 s.
  - The credential is checked again at each heartbeat: a revoked device or an expired console session loses its stream.
  - Shutdown closes all streams before `server.stop`.
- **Cheap reads** (Astra): conditional and delta reads where they pay for themselves (below). Live wakeups stay
  read-only: a wake that finds nothing new makes no server write (Sol).

### App: one stream, per-topic want/done, quiet pulls

- **`resource live = liveFeed(endpoint, token)`**, gated on `serviceLinked and page.onLine and not page.frozen`.
  - It is `fetch` with `exactStream` under the existing `net.fetch https:` grant, with `exactIdleTimeout: 45000`, so a
    half-open connection after a network change ends.
  - The cursor and counters live in module state, not in the arguments, because new arguments would reopen the stream.
  - The mapper returns a cumulative `{status, resets, topics: [{topic, n}]}` with local tick counters, so a burst that
    commits once loses nothing.
  - An old server's 404 maps to `unsupported`: polling as today, and the stream is tried again every 5 minutes (a proxy
    can answer 404 while the service restarts).
  - A change larger than 65,536 characters triggers one catch-up using its event ID. This bounds the JSON parsing
    and map updates on a single turn even when the server replays all 5,000 topics.
  - Reconnect backs off from 1 s to 30 s, never while a try is still connecting. A refused stream turn can leave
    the previous "open" answer current for the same arguments. While the resource is failed or pending, polling
    covers the gap. A failure retries just like a dropped connection. See Exact patch 0004 for wall-clock stalls.
  - The cursor moves only with a replay, a reset or a live change, never with `hello`, so a drop between `hello` and
    its replay asks again from the same place. Forgetting a topic (over 128 kept) counts as a reset.
  - `exactStream` does not change the app's compatibility id (Fable checked `bake/src/compat.rs`).
- **Want/done per topic** (Sol, Fable): each consumer derives `want` from its topic's tick plus `resets`. It marks
  `done = want` when it sends its pull, and a follow task retries while `want != done`. A poke that arrives while a pull
  is in flight, during playback, or while Compare is open stays owed until a pull covers it.
  - `episode:<open>/sync` → `runAutoSync`, read-only first: one GET of the version page, which also keeps Versions'
    list current. Only a moved head, or a local edit not yet shared, runs the full cycle. Self events stay eligible,
    since DEV-44 can return a merged head this device must still take. Playback still defers the fast-forward; the
    pull retries on pause for every author, not only agents.
  - `…/notes` → `pullCloudNotes`. Self events are skipped.
  - `…/listening` → `takeSpot` while paused. Self events are skipped. (Only these two skip self.)
  - `…/takes` → a quiet, GET-only take reload. Today's reload POSTs a retake resolve and says "Take list refreshed."
  - `…/proposals` → a quiet, GET-only proposal read. Today's `syncAgentInbox` POSTs the whole project and re-arms
    auto-accept. The Agents tab runs its own sync (which approves automatically) when it opens; a live event only
    reads, so a proposal the person is reading never leaves on its own.
  - `library`, `show:*`, `…/status` → a quiet library pull, `GET /v1/library` only.
    - Its own mutation: no "Up to date." notice, no scroll, no list spinner (Grok).
    - A show change never overwrites a draft being edited; the existing "The shared cast changed" card shows instead.
  - `provider-task:*`, `provider-tasks`, `settings` → re-read what is on screen.
- **Reconnect or `reset`:** every topic counts as changed once. That is one catch-up pull of what is shown. Launch
  pulls the library once.
- **Fallback:** while the stream is not open, today's polls run unchanged, plus an open takes panel every 15 s, the
  Agents tab, Background work, Providers and Connections every 30 s, and Generate every minute (their buttons went).
  On a Mac, which has no pull to refresh, the toolbar refresh and ⌘R come back on the Library, Show, Versions,
  Background work, Providers and Connections while the stream is not open.
- Background pulls use their own mutations: no list spinner, no greyed buttons. While it is open, the remote-discovery polls stop (5 s notes, 10 s
  listening, 30 s sync, 5 s assistant/provider). Outbox retries, edit debounce and pending publishes keep their timers.
- **Failures:** a pull that fails while the stream is open is owed again every 30 s until one succeeds (nothing polls
  then); a failed sync cycle is retried every 30 s.

### Never lag

- Pulls run as background `queue` mutations. Long loops already yield with `nextTurn`.
- Far fewer cycles: a quiet open episode no longer hashes every 30 s or parses every note every 5 s.
- A pull that finds nothing refreshes nothing, so no workspace rebuild.
- Delta and conditional reads:
  - Notes: `?since=<seq>` once the cursor safely covers notes skipped for unsent local edits.
  - Library: an `ETag` plus a 304.
  - Sync: the read-only head check above.

### Web console

`console.html` opens an `EventSource('/v1/events')` with its cookie session and reloads status and library on
`library` and `episode:*/status`.

### What the person sees (Grok)

- **Silence means current.** No "Updated just now".
- One quiet line where the Library refresh glyph was, and on the episode screens: **"Offline"** (no network) or
  **"Reconnecting…"** (the stream is down on a server that has it, after the first two quick retries failed). It is hidden while frozen or on an old server.
- **Go** (with their ⌘R):
  - Library and Show refresh, Background work refresh.
  - "Refresh shared cast", "Check again", "Refresh progress", "Refresh versions".
  - Both header "Check for proposals" icons, "Check for new takes", the provider receipt "Refresh".
  - "Refresh providers" and "Refresh connections".
- **Stays:**
  - Pull-to-refresh on lists, wired to the quiet pull.
  - "Check whether it arrived", "Recover", Connect/Reconnect.
  - Everything that asks Fish: available settings, Fish controls, voices, retained results, show evidence, Fish
    account.
  - "This proposal isn't on this device yet" keeps one **Try again**.
- **Strings:**
  - "Up to date." and "Take list refreshed." go.
  - "Refresh to check progress." becomes "It will appear here when it's ready."
- **Pause hold stays:** an incoming edit still waits for pause ("…'s changes load when you pause"). Lists update in
  place with no scroll jumps.

### Compatibility and rollout

- **New app, old server:** `/v1/events` answers 404, so the app polls as today.
- **Old app, new server:** nothing changes for it.
- No schema change, no grant change, no compatibility-id change.
- Teferi 3 is untouched: nothing merges, deploys or installs before Josh's OK. No live episode version is written by
  this work, and wakes are read-only.

### Tests

- **Service:**
  - Bus: batching after commit, dedup, ring, replay, reset, self.
  - SSE route: auth, hello, replay with `since` / `Last-Event-ID`, heartbeat, revocation, shutdown.
  - One test per emission point: the write publishes its topic.
  - Notes delta and library 304.
- **App:**
  - Pure mapper tests: cumulative bursts, reset, 404 → unsupported, errors → down.
  - Contract drives with `answer stream`: an event makes the pull run with no button, fallback polls while down,
    `prefer frozen` closes the stream.
- **End to end** (`service/autosync-fixture.ts` with a test SSE bridge, since Bun's fetch ignores `exactStream`):
  - Device A edits and notes; device B converges off the event alone.
  - A conflict still goes to Compare.
  - Reconnect catches up.
  - A self-echo is a no-op with no server write.

## Addressed notes and adopted takes

An MCP adoption moves the episode head and announces `/sync`. Addressing a review note announces
`/notes`. The notes response can arrive first, especially after reopening a saved episode. The
`/takes` event updates the take picker. Review plays the timeline, so fetching that list or the WAV
alone cannot make Play use the new take.

- When an addressed note points to a missing take, Review requests an automatic head check on the
  existing 400 ms schedule, even during fallback polling. The episode and the missing notes' revisions
  identify the request. A link to a take that was never adopted cannot trigger a continuous retry.
- Once a device has synced and confirmed live editing via `/live`, a clean automatic pull uses one
  history page to find the head. It can fetch the changed branch directly because adoption already
  updated live. First shares, unshared changes and older services retain generation preparation.
  The service checks that the episode exists and hasn't been deleted without building its audio manifest.
- Play and Fixed wait during catch-up. Before remains available. Playback still defers the timeline
  change, and the usual conflict and offline rules apply. A take still missing after sync keeps its warning.

The MCP regression in `service/live-episode.test.ts` delivers the note first and checks the new clip
and request sequence. `service/live-sync.test.ts` covers live and older servers and overlapping pulls.
`service/episode-autosync.test.ts` bounds the work done by metadata reads and checks deleted episodes.

## Adding live data

1. Server: after the write, `store.live.publish(topics.x(id))`; add the name to `topics` in `service/live.ts`.
2. App: a `want` derive on that topic, a `done` state, and a quiet pull task, as the other topics in
   `studio/members-live.contract` do.
3. A test that the write publishes the topic.
