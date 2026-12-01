# Local state, concurrency and storage: the course

Status: adopted 2026-11-30; steps 1–6 implemented in staging (not yet on Josh's devices). See "Where it stands" at the end. Five independent architecture reviews (Astra, Fable, Opus, Neon
and Grok; briefs and summaries in `.tools/lock-architecture/`) reached the same heading. Where they differed, the
choice below says why.

## What is wrong today

- **File locks used as an in-process mutex.**
  - Exact runs every storage call of a data module through one queue, one call at a time
    (`vendor/exact/js/src/prelude.js:260`). That includes `flock` and `unlock()` (`js/src/storage.js:463`).
  - A `flock` that has to wait holds the head of that queue for its whole timeout, and the holder's `unlock()`
    queues behind it.
  - So any two answers contending for one lock freeze all storage for 10 s and end in `EBUSY`, even when the holder
    needed only milliseconds. That is the "the lock is held by another" error.
  - `flock` exists in Exact for desktop cross-process installers (`reference.md:2924`), not for this.
- **Locks held across network and native awaits.** `sync-client.ts` (refresh, prepare, publish, resolve),
  `sources-music.ts`, `provider-work.ts` and `fastForward`. On iOS this caused the `0xdead10cc` kills (now contained
  by Exact patch 42).
- **Whole-file JSON rewritten on small changes.** `project.json` is 2.9 MB for Jace 3 and `review.json` is up to
  1.5 MB, and every edit, note or delivery reads and rewrites them. This drove the OOM aborts and the turn overruns.
- **A hand-written journal for cross-file commits** (`sync-apply.ts`), holding the full documents again, up to
  32 MiB each.
- **Tests fake `flock` as instant.** That's why none of this showed up in a test.

## The heading

**The data module is the single writer of its state. The open episode lives in memory. SQLite holds structured
state durably, in one database. Large immutable data is content-addressed files. No file locks in app code.
Network and long work run outside commits, then commit only if the version is unchanged.**

This is the pattern Exact documents:
- "An editor answers from memory and saves in the answer" (`reference.md:2088`).
- Writes that must stay together go in one SQLite `transaction` (`reference.md:2110`).
- A collection that grows or is queried goes in SQLite (`recipes/files-and-grants.md:9`).

| State | Owner |
|---|---|
| Open episode (current state, undo/redo) | An in-memory store, persisted to SQLite rows: `episodes`, `episode_states`, and a content pool keyed by hash. That pool is the shape `document-codec.ts` already packs. History loads lazily. |
| Notes, receipts, contexts, pending delivery | SQLite rows per note and receipt, indexed by episode; the open episode's notes are also held in memory. |
| Sync state, publish outbox (with its `requestKey`), library, listening, mailboxes, provider and music caches | SQLite tables, plus a `kv(namespace, key, json, version)` table for small ones. |
| Cloud branches (refetchable) | Content-addressed files in `app:/cache`. |
| Restore points | Pointers to stored states, not 1–3 MB copies. |
| Audio, mixes, exports | Write-once files owned by the native module, referenced by path or hash from rows. |
| Settings and secrets | `state … persist` and `store`, unchanged. |

One database file, `app:/data/studio.db`, because `ATTACH` is refused. That way one transaction can change the
document, notes and sync state together, which retires `sync-apply.json`.

## How code changes state

- **Reads** (resources) answer from the in-memory store, or from one narrow indexed query. Never reread a whole file.
- **Writes** (mutations) go through `store.commit(change)`, where `change` is synchronous and typed so it cannot
  return a Promise. In the same turn the commit:
  1. swaps the in-memory value;
  2. bumps the version;
  3. issues one `db.transaction([...])`.

  Exact's queue lands the transactions in order. A read-compute-write that must span turns uses a small
  per-aggregate in-memory gate: no storage calls, never held across I/O.
- **Background work** (sync, delivery, pulls, downloads, imports): snapshot the state and its version, do the I/O
  and heavy work with no gate held, then `commitIf(version, change)`. Duplicates are joined by an in-memory
  single-flight map, not refused.
- **Version guard in SQL.** A guarded UPDATE that changes 0 rows still "succeeds" inside a batch. So each batch
  starts with a statement that fails it when the version moved. For example, insert into a
  `guard(ok CHECK ok = 1)` table, comparing the stored generation with the expected one. This also protects
  against a second writer on the Mac.

## Where the data lives

`app:/data` is in the App Group only because `live_activities` creates the group. The Live Activity reads nothing
from it: it gets pushed state.
- SQLite in the App Group is a `0xdead10cc` risk of its own. Apple's rule names SQLite locks, and patch 42 does not
  cover them.
- So Exact should put `app:/data` in the app's private container, with an explicit shared path only for what an
  extension reads. Exact did the same for its own update store (`WidgetContainer.swift:37`).
- The host migrates the files once: copy, verify, switch a marker, keep the old copy for a release.
- This must land **before the episode history moves into SQLite**. Until then, SQLite use stays short: open,
  transaction, close, never across `fetch` or `nextTurn`.
- Patch 42 stays as a safety net.

## Steps (each ships alone, safe on live data)

1. **Remove app locks.**
   - Replace every `storage.fs.flock`/`holdLock` site with in-memory per-aggregate gates.
   - Restructure the network and native sections into snapshot → I/O → version-checked commit.
   - Add an Exact-faithful storage fake for tests: one queue, `flock` occupying the head, virtual time, and a
     failure if `fetch`/`native.later` runs under a gate.
   - No data format change and no new binary. This ends the 10 s freezes and `EBUSY`.
2. **In-memory stores for the open episode and its notes**, over today's files.
   - Reads stop rereading 2.9 MB.
   - Writes become synchronous commits plus the existing file save, issued in the same turn.
3. **`studio.db`.**
   - Grant `sqlite.open`; this needs a new binary and runtime 10.
   - Import `review.json` into note and receipt rows with copy, verify, then rename to `.migrated`.
   - Move the publish outbox in.
4. **Exact: private `app:/data` for apps whose extensions read no `app:/` files**, with a one-time host migration.
   **Exact: a waiting `flock` must not block the storage queue**, refused or moved to its own lane; document `flock`
   as cross-process only, and `0xdead10cc` in App Groups.
5. **Episode history into SQLite rows** (with a round-trip check on Jace 3). Sync state follows into one
   transaction, and `sync-apply.ts` is deleted.
6. **The remaining JSON stores**, one at a time.

## Rules for every new feature

- A setting is `state … persist`; a secret is `store`; anything editable or growing is a row in `studio.db`,
  owned by one store; a large immutable artifact is a hash-named file written once (to a temporary name, then
  renamed).
- Read from the store's memory or one indexed query. Never reread a whole file in a resource.
- Change state only through `commit(syncChange)` or `commitIf(version, syncChange)`. Things that change together go
  in one transaction.
- No `fetch`, `native.later` or timer inside a commit or gate: snapshot, then I/O, then a version-checked commit.
- No `storage.fs.flock` in `studio/*.ts`, no hand-written journal, and no JSON file that is read, changed and
  written back.
- Resources return raw values (epoch ms, ids); Contract formats them.
- Each new store ships with tests on the Exact-faithful fake:
  - an interleaving test;
  - a byte budget on real-size data ("a note edit reads 0 bytes of the document");
  - a per-turn budget check.

## Where it stands (2026-11-30, staging)

| Step | Where |
|---|---|
| 1. No app locks | `studio/gates.ts` (`gate`, `withGate`, `singleFlight`, `inOrder`). No `storage.fs.flock` in `studio/*.ts`. Sync refresh, prepare, publish and resolve, provider work and music imports do their I/O outside gates. |
| 2. In-memory stores | `app-document.ts` (a trusted document per storage) and `app-review.ts` (notes); `store-events.ts` tells them when another writer replaced their state. |
| 3. `studio.db` | `db.ts` (opened once, migrated by `user_version`); `review-store.ts` (a row per note and receipt; changed rows only). |
| 4. Exact | `vendor/exact`: `app:/data` stays private for apps whose only extension is a Live Activity, moved from the App Group on first launch (`host/apple/src/app_files.rs`); a waiting `flock` no longer holds the storage queue (`js/src/storage.js`); docs on `0xdead10cc`, data location and the SQLite version guard. |
| 5. History and sync | `document-store.ts` (a header row, a row per history state, a row per pool entry; changed rows only) and `sync_state` rows; `applySync` in `sync-apply.ts` commits the document, notes and sync state in one transaction. A `sync-apply.json` from an older build is replayed once. |
| 6. Other state | `state-files.ts`: 18 modules' JSON state (library, listening place, mailboxes, caches…) as `state_files` rows keyed by their former path. |

**Legacy files.** `project.json`, `review.json`, sync state files and the other state files are imported on first use. The first two are renamed `.migrated`. The rest stay as backups and are superseded by their row. Nothing is deleted.

**Still files, on purpose:**
- Recordings and other audio.
- The takes cache (`takes/`, sharded per episode and rebuilt from the service).
- Cloud branches and restore points (immutable).
- Archived sessions of episodes not open.

**Tests:**
- `bunfig.toml` preloads `service/testing/gate-watchdog.ts`. A gate wait over 3 s fails, a fetch made while a gate is held fails, and each fake storage gets an in-memory SQLite with Exact's rules.
- `service/staging-budget.test.ts` runs on a copy of a long episode's real data. It checks that notes and the document import exactly, that note actions read none of the document, and that an edit writes 4 statements (about 4 KB, against a 2.9 MB rewrite before).

**Still to do:**
- Install a new binary on the devices (Swift and the `sqlite.open` grant change the compatibility identity).
- Watch the first-launch move of several GB from the App Group on a real iPhone. The copy fallback could be slow at launch if the sandbox refuses the rename.
- Secret leases still take kernel file locks in the App Group (Exact's credential store).
