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

## 0003: an iOS slider sends no `input` after its release

iOS only (`host/apple/Sources/ExactControls/IOS/RangeIOS.swift`).

- **Bug.** On iOS 27.3, `UISlider` sends one more `valueChanged` a few milliseconds after the touch ends. Exact forwards it as an `input` that arrives after the release's `change`. The release cleared the slider's last-sent value, so the duplicate isn't filtered out. The app holds the scrubber knob at an `input` value until the next `change` (`scrub`/`seek`, members-score.contract), so the clock and scrubber froze at the drag's end while audio played on. Josh's trace of Dec 3 shows it: `change view 429 (seek)` at t=30924 ms, then `input view 429 (scrub)` at t=30927 ms.
- **Fix.** `rangeMoved` ignores a `valueChanged` when the slider is not tracking a touch. The release's `change` carries the final value. VoiceOver and the agent's `type` move the slider through `commitRange`, so this doesn't affect them.
- **Test.** The agent's `type` doesn't use UIKit's touch path, so no contract test reaches this. It was checked with a real drag on the iOS 27.3 simulator: before the fix the clock stayed at 0:13 while playing; after it, it moved on from 0:14 to 0:18.

## 0004 makes a wall-clock stall in the live feed recoverable

Exact times a stream message after it arrives. A turn that used 8.2 ms of CPU but took 2,163.1 ms of wall time
hit the 1,000 ms backstop. The runtime dropped the stream, kept its last value and sent the diagnostic to the
Apple development window. The service's response time is outside that measurement.

The patch keeps the refusal, overrun counter, error event and log. Only a wall-only refusal in the `liveFeed`
mapper reaches the runner as a timeout. CPU overruns, snapshot deadlines and other sources keep their warnings.
Studio handles the failure with polling and backoff in `members-live.contract`. For an existing checkout, run
`sh tools/bootstrap.sh` to apply the patch before rebuilding the native app. Run `cargo test --locked -p exact-js --lib live_feed_mapper_wall_stall` in the patched checkout to check it.

## 0005: on the Mac, a control that did not change is left alone

macOS (`host/apple`), plus one test in `BarReadsMacTests.swift`.

- **Behaviour.** When a native button's words changed, the host asked the kernel again for the face of every native button, segment and shortcut in the window, one blocking call each. It also presented the whole window toolbar again, with a forced layout.
- **Why the app needs it.** A clock inside a button did this on every playback tick (Dec 22: 11.4 ms of main thread per tick in the timeline, 2.4 ms after this patch and the app's own change).
- **Fix.** `NodeView.face` uses the host's face cache, as iOS does. The toolbar is presented again only when a control that it shows has changed. A segmented control sets only the segments that differ.
- **Test.** `testAPageButtonsNewTitleDoesNotPresentTheBar`. In a debug build, `EXACT_BAR_SHADOW=1` checks each skipped presentation.

## Dropped on 2026-12-01 (not needed by the app)

These were local changes in the checkout. Upstream doesn't have them either. They were dropped because the app no longer calls `storage.fs.flock`; the data module uses in-memory gates instead (`studio/gates.ts`).

- **Waiting for `storage.fs.flock` without holding the module's storage queue** (`js/src/storage.js`, `js/src/prelude.js`, JS tests). A waiting `flock` holds the queue, so another answer's `unlock()` can never run and the wait always times out with `EBUSY`. This is a real upstream bug, worth reporting to Exact.
- **ibex local patch 42,** an in-process `flock` on iOS-family hosts (`stdlib/fs_more.rs`, `task.rs`). Only the JS `flock` reaches it.
