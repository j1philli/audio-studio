# Note-driven review queue (Dec 10)

Josh: "audio studio should have an easy to access section of what needs my verification … the notes I make can be the
focal point … when a new take is made or something is adjusted it is linked to the corresponding note … the note can
go into an addressed state … then I can easily listen to just that line and mark it fixed or back to needing review."

Pod Bot: "I need a way to link each new take or edit to the note it addresses and to mark the note addressed."

## What exists today (audit)

- **Notes** are Josh's Fix/Praise marks. Each device keeps them in its own `studio.db` (`review_notes`, one row per
  note, `review-store.ts`). A note has a device-local `id`, a shared `entityId` on modern devices, a `version` (last write wins),
  and an `anchor` that names the clips and takes it heard. `deliverNotes` posts them to `POST /v1/episodes/{id}/feedback`
  (service table `episode_feedback_v2`, one row per entity). Other devices take them every 5 s through
  `GET /v1/episodes/{id}/notes` (`pullNotes`, `mergeCloudNotes`).
- Notes also travel inside synced versions (`cloudReview` / `cloudMarker` in `sync-format.ts`). **Both schemas are
  `.strict()`**, so a new field on a note would be refused by the live 0.19.1 service and by older app builds. Review
  state therefore lives separately in storage and is added to live read responses.
- **Pod Bot** reads notes through `get_episode` (`feedback`, each with `lineId`, which is the clip id) and adds its own
  notes with `add_review_note` (`agent_review_notes`, shown as "From agents"). Takes: `request_line_retake` and
  `adopt_line_take` (the take id is the job UUID; adoption lands a live version). Edits: `propose_sync_edits`,
  `revert_sync_change` and `restore_episode_version`, each landing a cloud version (sha256). Nothing links any of
  these back to a note.
- **The Review view** lists every note with its L-number, context, time and send status ("Sent" / "Changed since sent").
  It has no idea whether anything was done about a note, so Josh hunts through Pod Bot's change lists by hand.

## Note states

| State | Who sets it | Meaning |
| --- | --- | --- |
| `open` (no row) | — | Josh's note; nothing done yet |
| `addressed` | Pod Bot (or the owner over MCP) | A change was made for it; waiting for Josh to listen |
| `fixed` | Josh | Verified; done |
| `reopened` | Josh | "Needs review again"; back on Pod Bot's list |

Transitions: address is allowed from every state (from fixed, a new change means Josh should listen again).
**Fixed** is allowed from any state. **Needs work** (`reopened`, with an optional reason that Pod Bot reads as the
owner's reply) is allowed from addressed or fixed. **Undo** (verdict `addressed`) is allowed from fixed or reopened.
A repeat of the current state changes nothing (`changed: false`).

`rev` counts Pod Bot's changes only: each address bumps it; links and verdicts don't. A verdict carries `expectedRev`
(the rev Josh listened to), so a verdict on a change Josh didn't hear is refused (`note_review_changed`) and the app
asks him to listen again. Pod Bot's side is `expectedSeqs`: each note's `seq` moves with every change, the owner's
verdicts included, so a note sent back since Pod Bot read it is refused (with the owner's reason) rather than
addressed blind. The call is all or nothing. Praise can carry instructions for other work. `address_review_note` accepts only live, writable Fix notes and refuses praise (`praise_note`).

## Data model (service schema 15 → 16, additive, re-runnable)

- `note_reviews(episode, entity, state, rev, summary, reply, updated, by_kind, by_id, by_label,
  PRIMARY KEY(episode, entity))` holds the current state.
- `note_review_events(seq INTEGER PRIMARY KEY, episode, entity, rev, action, state, by_kind, by_id, by_label, detail,
  created)` records the history (address, link, verdict). The per-episode `reviewSeq` is the largest event `seq`, and
  each review carries its own `seq`, so a device merges per note and a late pull never undoes a newer one.
- `note_review_requests(episode, actor, key, request, result, created, PRIMARY KEY(episode, actor, key))` makes every
  write idempotent: a replay returns the first reply (`replayed: true`); a reused key with different content is
  refused with `request_key_reused`.
- `note_review_links(episode, entity, kind, target, line, by_label, created, PRIMARY KEY(episode, entity, kind, target))`:
  `kind` is `take` (a take/job UUID of this episode, checked against `episode_takes`) or `edit` (a cloud version of
  this episode, checked against `cloud_versions`).

A rollback to deploy-32 (schema 15) is `rollback.py --schema 15`: 0.19.1 never reads these tables, and the next
deploy re-runs v16 as a no-op (`CREATE … IF NOT EXISTS`; tested). The migration ships only with a deploy Josh OKs.

## Agent API (MCP), for Pod Bot

- `list_review_notes {episodeId, line?, lineId?, states?, includeDeleted?, includePraise?}` lists Josh's notes with
  `entityId`, `lines` and `lineLabel` ("L6"), `lineId` (the script line id, as in `request_line_retake`), `comment`,
  `kind`, `at`/`end`, `speaker`, `heardText`, `state`, `rev`, `seq`, `summary`, `ownerReply`, `links`, the last 20 events,
  and `deleted`. With only `episodeId`, it returns all owner notes, just like `GET /v1/episodes/{id}/note-reviews`.
  Both kinds (`fix` and `keep`, meaning praise) and all four states are included. Withdrawn notes carry
  `deleted: true`. Set `includePraise` or `includeDeleted` to false to exclude those notes. Older deliveries
  without a shared ID have a stable listing key and `readOnly: true`. They cannot receive links or verdicts.
  `counts` totals live notes by state before line and state filters. It includes praise by default.
  `emptyClusters` groups live, writable, unfixed bare Fix taps within three seconds of one another on one line.
- `link_review_note {episodeId, entityId, links: [{kind: "take", takeId} | {kind: "edit", versionId}], requestKey}`
  attaches a take or edit without changing the state (work in progress).
- `address_review_note {episodeId, entityIds (1–50), summary, links?, requestKey, expectedSeqs?}` attaches links and
  moves each note to `addressed` with a short summary ("Retook L6 slower; adopted take 3f2c…"). Idempotent by
  `requestKey`. It works on archived episodes (like `add_review_note`) and spends nothing.
- `set_review_note_verdict` (owner only) sets `fixed`, `reopened` (with a `comment`) or `addressed` (Undo), for owner
  MCP clients and tests.
- The descriptions of `request_line_retake`, `adopt_line_take`, `propose_sync_edits`, `revert_sync_change` and
  `restore_episode_version` now say they don't touch review notes and point to `address_review_note`.
- Every address and verdict is also logged in `get_agent_activity` (`review_note_addressed`, `review_note_verdict`).

For pending audio fixes, call `list_review_notes` with `episodeId`, `includePraise: false`, `includeDeleted: false`
and `states: ["open","reopened"]`. Skip entries marked `readOnly`. After the retake or edit, call
`address_review_note` with the take ID or the `liveVersion` the edit returned.

## Sync (through the normal notes path)

- `get_episode` and `GET /v1/episodes/{id}` include each feedback note’s kind and current review state.
  `get_sync_version` lists both kinds as saved in that snapshot. Use `list_review_notes` for current state.
- `GET /v1/episodes/{id}/notes` returns synced notes with their kind and state. Devices still receive `reviews`
  (state, rev, summary, links and who, per entity) and `reviewSeq`. The stored delivery and snapshot formats
  remain unchanged.
- `pullNotes` stores them in this device's `studio.db` (`state_files` row `note-reviews/<episode>.json`, written only
  by pulls, so the app's schema doesn't change) and returns `reviewSeq`; the queue resource is keyed on it, so the
  queue updates without a refresh.
- Josh's verdicts are local-first: the row changes at once, the verdict waits in a separate outbox row
  (`note-verdicts.json`) and is posted to `POST /v1/episodes/{id}/note-reviews/verdict` with its `requestKey` and
  `expectedRev`, retried every 15 s while any wait. Only a refusal that can't succeed later (the note changed, was
  deleted, an invalid transition) drops it, with a notice; anything else keeps it for the next try.
- No new state lives on the note itself, so version sync, merge and the strict snapshot schema are untouched.

## The Review view, redesigned

At the top of Review, a **To check** section lists addressed notes in script order. Each row shows:
- `L6 · Maya`, your note, and Pod Bot's summary ("New take · Retook slower");
- **Play** (one tap): the line in place, from 2 s before it to 1 s after, on the main transport (a toggle plays the
  line alone). It finds the line's current clips, preferring the clips that play a linked take;
- **Before**: what you heard when you marked it (the note's captured audio);
- **Fixed** and **Needs work**: one tap each; the row leaves the queue at once, with **Undo**, and Needs work offers
  **Say why** (a short reason Pod Bot reads as `ownerReply`).

Below it, **Back with Pod Bot** lists the notes Josh sent back, and **Fixed · N** is collapsed. Open notes stay in
the existing Notes list only, so nothing is listed twice. The **Review** tab reads "Review · N" (N to check), on both
Mac and iPhone (the same contract; the rows wrap on a phone).

## Tests

- Service: state transitions, including every refused one; idempotency and replay; stale `expectedRev` and `expectedSeqs`; praise refused; link
  validation (wrong episode, unknown take or version); `reviewSeq`; MCP scope (read, propose, owner, out of scope);
  migration 15 → 16 and a re-run after a rollback.
- App against a real service (`testing/review-client`): Josh's note → Pod Bot addresses it → the device pulls and the
  queue lists it → Fixed / Needs work offline then online → a stale verdict is refused and dropped.

## Out of scope / not done here

- No deploy, install or prod data. Schema 16 ships only when Josh OKs a deploy.
- Agent notes (`add_review_note`) stay as they are; the queue is about Josh's own notes.
- Linking from inside `request_line_retake` and `adopt_line_take` (a `notes` argument) could come later; for now
  linking is an explicit call.
- Deferred to keep clear of the sync rework: the badge in the episode list (the service already returns `toCheck`
  per episode in `/v1/library`; the app's library path is left alone), and state chips in the Notes list.
- An edit link is checked to be a version of this episode, not that it is still the live one.
