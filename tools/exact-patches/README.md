# Local Exact patches

`tools/bootstrap.sh` checks out Exact at the pinned `REV` in `vendor/exact`, then applies each `*.patch` here in name order. A patch that is already applied is skipped. Each patch is one that upstream Exact (github.com/expo/exact) doesn't have yet and that the app still needs. Remove a patch once upstream covers it.

## 0001: an app with Live Activities and no widget keeps its `app:/` files in its own container

Apple only (`host/apple`), plus its tests and the `docs/reference.md` text.

- **Behaviour.** An app with a widget keeps `app:/data`, `app:/cache` and `app:/tmp` in its App Group, where a widget's refresh can read them. An app whose only entries are Live Activities now keeps them in its own container instead. The kv store, the Keychain service and the secret leases stay in the App Group.
- **Moving existing data.** On first launch, the app moves an existing App Group `data` across. The move is journalled, resumable, and verified wherever a copy is needed. A private `data` that already existed is kept aside as `data.stale-<time>`.
- **Why the app needs it.** iOS kills a suspended app that holds a file or SQLite lock in a shared container (`0xdead10cc`). Audio Studio has one Live Activity and no widget, and the installed builds have already moved its data. A build without this patch would look in the App Group again, which is now empty.

## 0002: a page under the top of a sheet's own stack is not behind the sheet

iOS only (`host/apple/Sources/ExactNavigation/IOS/ModalIOS.swift`).

- **Bug.** Exact treats a node as inert, behind a presentation, when its view is not inside a live presentation's controller view. When a page is pushed inside a sheet (Settings › Storage), UIKit takes the page below it out of the window, so that page's header buttons are made disabled. On Back, Exact projects the bar before UIKit puts the page's view back, so its bar buttons stay disabled: Settings' Done shows dimmed and doesn't take a tap.
- **Fix.** `inertBehind` also counts as live every page in the presentation's own navigation stack.
- **Test.** `navigation-model.test.contract`, "Settings opened in an episode is a sheet above it, with its pages inside". Upstream's agent has aimed at UIKit's own bar control since b506ff461 (Nov 24), which is what exposed this; the old agent pressed the node and missed it.

## Dropped on 2026-12-01 (not needed by the app)

These were local changes in the checkout. Upstream doesn't have them either. They were dropped because the app no longer calls `storage.fs.flock`; the data module uses in-memory gates instead (`studio/gates.ts`).

- **Waiting for `storage.fs.flock` without holding the module's storage queue** (`js/src/storage.js`, `js/src/prelude.js`, JS tests). A waiting `flock` holds the queue, so another answer's `unlock()` can never run and the wait always times out with `EBUSY`. This is a real upstream bug, worth reporting to Exact.
- **ibex local patch 42,** an in-process `flock` on iOS-family hosts (`stdlib/fs_more.rs`, `task.rs`). Only the JS `flock` reaches it.
