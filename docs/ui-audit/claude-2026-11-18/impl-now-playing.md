# Native media integration: Now Playing, system media commands, and Fix from a Live Activity

**Owner's request:** "Native integration into audio playing, especially on mobile: the OS registers it as a player so I can play and pause it. 5-second forward and back. If there's a custom option, a Fix button that opens the Fix dialog in the app at the exact moment we're at in the episode."

**Result:** All three parts are built. The Fix button is path (a): a Live Activity with a Fix link. Exact supports activities and links in their placements, so the fallback (b), `bookmarkCommand`, was not needed and stays disabled.

## Where each part shows up

| Surface | What the person gets |
|---|---|
| iPhone lock screen and Control Center | **Now Playing.** Title is the episode, artist is the show, album is "Audio Studio", artwork is the app icon. Also shows duration and elapsed time. Controls: play/pause, ±5 s skip buttons (in place of previous/next track), and a draggable scrubber. |
| iPhone lock screen (below Now Playing) | **Live Activity.** Episode and show, a live progress bar and elapsed timer (or "Paused · m:ss"), and a **Fix** button. |
| Dynamic Island | Compact: a waveform glyph and the elapsed timer (a pause glyph while paused). Minimal: the glyph. Expanded: title and show, timer, progress, and **Fix**. Play/pause and ±5 s live in the system's media view, not in the activity (see Limits). |
| AirPods, headphone remotes, CarPlay, Apple Watch Now Playing | The same command set: play/pause, ±5 s skips, scrub. |
| Mac | Now Playing in Control Center and the menu bar, with the same metadata, ±5 s and scrubbing. The keyboard's play/pause key drives it. A Mac has no Live Activities, so it has no Fix button. |

## Design

### Who publishes
- The app plays through its own AVAudioEngine module (`studio/modules/apple`), not Exact's `audio` element. So the module publishes Now Playing itself, through `MPNowPlayingInfoCenter` and `MPRemoteCommandCenter`. The new class is `StudioNowPlaying` in `NowPlaying.swift`.
- Exact claims Now Playing only for a `video` or `audio` element with `metadata=` (its video arm's `NowPlaying.swift`). The app has none, and uses no Exact sound, speech or capture arm. So Exact never assigns or clears Now Playing here. Its `AudioSession` owner never runs, which means it never resets the category under the player.
- **Audio session.** `StudioLiveAudio.start()` sets `.playback`, mode `.default`, no `.mixWithOthers`, and activates it. That is a non-mixable playback session, which iOS requires before it shows Now Playing. `app.json` already had `audio_session: "playback"` and the `audio` background mode.

### When it is published (`StudioNowPlaying.observe`)
- **Appears** once the described source has played in this process. Opening an episode alone claims nothing.
- **Stays** through pauses, including a pause at the end of a review range.
- **Cleared** in three cases:
  - the episode plays to its end;
  - the app describes no source (no episode open);
  - the module is destroyed (`destroy()`).
  On the Mac, `playbackState` becomes `.stopped` when it clears, and `.playing`/`.paused` on each change otherwise.
- **No per-frame spam.** Every player reply passes through `observe`, including the app's 100 ms status polls. It republishes only when something changes that the system cannot extrapolate from the last elapsed time and rate:
  - play or pause;
  - a position that moved more than 0.75 s from where the system would expect it, i.e. a seek;
  - a new duration (clip edits rebuild the mix);
  - a new source or title.
- **Commands.** Enabled while published:
  - play, pause, togglePlayPause;
  - skipForward and skipBackward, with `preferredIntervals = [5]`;
  - changePlaybackPosition.

  Disabled: nextTrack, previousTrack, seekForward/Backward, stop, rate, repeat, shuffle, like, dislike, bookmark and the language options. Disabling next/previous track is what makes the lock screen show the ±5 buttons. Everything is disabled again when the entry clears.
- **Under the agent** nothing is assigned and no command target is added, as Exact does for its own media session, so a drive never takes a developer's media keys. The built entry is still readable (`readback`).

### Auditions (previews): Now Playing follows the audition
I chose to reflect auditions ("Preview · …") rather than keep the episode. The transport model makes the audition the owner:
- The native player has **one owner**. While a preview plays, `activeSource` is the audition's source (`members-audition-state.contract`).
- The transport's buttons act on it. `toggle` and `seek` branch on `auditionActive`.
- The route's footer shows the audition's label in its "preview" mode (`previewOwner == url`).

So the system's play, pause and ±5 act on the audition, exactly as the in-app buttons do. Now Playing should name what those buttons act on: `Preview · <auditionLabel>`, for example "Preview · Maya · current edit · in episode". When the preview ends, the episode returns, paused at its parked place.

The Live Activity keeps showing the **episode**, paused at `parkedAt`, because its Fix marks the episode. A Fix link leaves the preview: its route changes, and `leavePreview` follows `previewOwner`.

### Media commands reach the app's own transport
1. **Applied natively first.** A command is applied to the player at once (`StudioLiveAudio.remote`), because the app may be suspended or in the background when it arrives.
   - `StudioRemoteIntent.resolve` turns every command into an **absolute** target. A toggle names the state it leads to; a skip names the clamped position it lands on. Repeating a command therefore can't undo it.
   - A play or seek also lifts a review range's end, as the app's own Play and seek do (`selectionOnly = false`).
2. **The app hears of it.** The module records the command as state in its `media` record: paused or not, the last seek's sequence number and target, and a per-process `session` id. It then calls `context.changed("studio.media")`. The resource `media = mediaState()` (`sources-media.ts`) is asked again, because it `native.watch`es that topic.
3. **The app follows with its own transport actions** (`members-media.contract`):
   - `followMedia` calls the **same `seek(t)` the scrubber uses**;
   - `followMediaPlay` calls the **same `toggle()` the Play button uses**.

   So `paused`, the playhead, `followPlayback`, `selectionOnly` and the remembered listening place (`saveListening`) all stay consistent with the audio.
   - **Stale answers.** A record from another `session` is only a baseline: an answer kept from an earlier launch is never replayed.
4. **No audible jump back.** The app's follow-up `transport` command carries a new seek counter at exactly the remote seek's target. The player acknowledges it without resetting the graph (`remoteSeekAt`), so the audio doesn't jump back by the round trip's length. A later seek of the app's own still resets the player as before.
5. **A remote pause** while the app thinks it is playing is also caught by the existing 100 ms poll (`receivePlayback`). The two paths agree, because both set the same `paused`.

### Fix at the current moment: the Live Activity
- **Declaration.**
  - `app.json` `live_activities` declares the `episode` kind, using `EpisodeActivity` in the new `studio/activities.contract`.
  - `protocol_handlers` registers the `audiostudio` scheme at the new `link "/link"` route.
  - `data: ["privacy"]` lets the placements say `data-privacy="public"`: the title is as public as Now Playing's on a locked phone.
- **The activity** is read-only, so its controls are links. Each placement's first link is also its tap target, so the episode's `audiostudio://open?show=…&source=…` comes first and Fix comes after it:
  - Lock screen: the waveform glyph opens the episode, then the progress row has **Fix**. Tapping anywhere else on the card also opens the episode.
  - Expanded Island: the leading glyph and the bottom's progress bar open the episode; the bottom region also has **Fix**.
  - Text stays outside links, which would draw it in the link tint.
  - Compact and minimal: no link, so a tap opens the app.
- **Lifecycle** (`syncActivity`):
  - Started while Now Playing is published for the open episode, and ended when it clears. A leftover activity from an earlier launch is ended when the app starts.
  - Updated on play, pause, seek, audition start/end, and title or duration changes, never per frame. While it plays, `progress start/end` and `time format="timer"` advance on the system clock.
  - State is the episode, show, ids, playing, position, duration, and the wall-clock `anchor` at which the position was read.
- **The Fix link**: `audiostudio://fix?show=…&source=…&at=…&anchor=…&playing=…`.
  - `follow` (the root's `navigate=`) and, at cold launch, `openLaunchLink` route `/link?u=…` to `receiveLink`.
  - It opens the episode (`followLocation(path("home", …))`) and asks the module for the moment (`fixMoment`).
  - Once the episode is ready (`markFix`: documentReady, mixReady, no preview, no save in flight), the app does three things:
    - pauses;
    - seeks to the moment (the scrubber's `seek`);
    - marks a Fix there with `markAt("fix", t, wasPlaying)`. `addReview` is now `markAt(kind, at, not paused)`, so this is the Mark button's own path.

    The Mark composer opens docked on the episode, anchored to that marker.
  - I chose to pause because the person came to write a note about this moment; playback running on under the composer would carry the playhead away from it.
- **Which moment.**
  - **Primary: the native player's position when the app came forward.** The module records it on `UIApplication.willEnterForegroundNotification`, but only for a source this process has played, and only for 15 s. Otherwise it uses the player's position now.
  - **Fallback**, when the app was not running or the player has not played that episode in this process: the link's `at`. If the link says it was playing, the time elapsed since `anchor` is added. The URL can't carry the live time itself, because an activity's link is fixed until its next update.
- **Abandoned links.** A Fix link whose episode never becomes ready is dropped after 30 s (`expireFix`), so a later visit doesn't open a composer nobody asked for.

## Limits (precise)
- **No custom buttons on the system player.** The lock screen and Control Center player shows only the standard commands. A "Fix" there is impossible, which is why Fix lives in the Live Activity.
- **The activity can't hold play/pause or ±5.** Its controls can only be links: Exact renders activities read-only and supports no App Intent buttons (`Button(intent:)`). Those controls stay with the system player (Control Center, lock screen, the Island's media view).
- **Fix lands where playback was when the app came forward, not at the tap.**
  - On a locked iPhone, iOS asks for Face ID or the passcode before opening the app. The audio keeps playing, so the anchored moment is after the unlock, typically 1–2 s past the tap.
  - On an unlocked phone (Dynamic Island, banner) the difference is the app's activation time, roughly a few hundred ms.
  - No API tells an app when a link in an activity was tapped.
- **Starting the activity needs the app in the foreground** (ActivityKit). Playback started by a remote command after the app was suspended gets Now Playing, but its activity starts the next time the app is in front.
- `bookmarkCommand` (path b) is not used. The iPhone lock screen and Control Center don't show it; only accessory surfaces such as CarPlay's or a watch's Now Playing may. And a remote command can't bring the app forward, so it could only drop a marker, never open the composer.

## Files
- `studio/modules/apple/NowPlaying.swift` (new): `StudioNowPlaying`.
- `studio/modules/apple/LiveAudio.swift`: `StudioRemoteIntent`, `remote(_:value:)`, `moment()`, the `remoteSeekAt` acknowledgement, the `observe` hook.
- `studio/modules/apple/StudioAudio.swift`: ops `nowPlaying` and `moment`, `call op:"media"`, the foreground moment, `destroy()`, and the agent-only `STUDIO_REMOTE_SCRIPT`.
- `studio/sources-media.ts` (new): `mediaState`, `describeNowPlaying`, `fixMoment`. Registered in `app.ts`.
- `studio/members-media.contract` (new), `studio/activities.contract` (new), and `studio/shapes.contract` (`MediaState`, `FixMoment`, activity shapes).
- `studio/app.contract`: the `link` route and its launch view; `follow` now splits link handling from `followLocation`.
- `studio/members-timeline.contract`: `addReview` delegates to `markAt`.
- `studio/app.json`: `protocol_handlers`, `live_activities`, `data`.
- Tests:
  - `studio/media.test.contract` (new);
  - `studio/tools/now-playing-remote.test.contract` (new, agent-only);
  - `tools/audio-test/main.swift` (16 checks).

## Verification
| Gate | Result |
|---|---|
| `contract build app.contract --json` | Only the 2 baseline `tamber-unreachable` warnings. |
| `tools/check.sh` | **551 pass**, 0 fail; `check: ok`. |
| `sh tools/test_audio.sh` | 57 PASS, 12 of them new: the command mapping (toggle, play/pause, ±5 clamps, scrub clamps, refusals), "no episode, no action", the paused skip lifting a review range, and the app's repeat of a remote seek being acknowledged. The app's own next seek still moves the player. |
| `sh tools/test_audio.sh --playback` (Mac lock) | 77 PASS, 16 new. On the audio device: a media toggle starts playback; the app's repeat of a remote seek doesn't jump the audio back; a media pause holds the consumed sample; a heard moment exists only after playing. |
| `studio/media.test.contract`, iOS (`9B3701AE…`) | **5/5**: <br>• Now Playing title, artist, album, duration and rate while playing and paused;<br>• an audition retitles it "Preview · …" and the episode returns;<br>• a cold-launch Fix link opens the episode at the composer, marked at the link's 7.5 s and paused;<br>• a warm Fix link while playing marks at the player's moment and pauses;<br>• an open link returns to the episode. |
| `studio/media.test.contract`, macOS | 2 passed, 3 skipped (the link tests are iOS-only, so nothing opens a URL on the Mac host). |
| `studio/tools/now-playing-remote.test.contract` with `STUDIO_REMOTE_SCRIPT=500:pause,1000:skipForward,1500:play,2000:skipBackward,2500:position:12` | **Passes on macOS and iOS.** Each command, delivered through the same path as the system's targets, moves the app's own `paused` and `at`, and the remembered place (`listeningState.at` ≥ 12 after the scrub). |
| Full macOS suite (`tools/native.sh test macos`, Mac lock) | **101 passed, 0 failed, 6 skipped.** Baseline 99/0/3, plus 2 new and 3 iOS-only skips. A first run was void: a comment edit mid-run made the build stale. |
| Full iOS suite (`tools/native.sh test ios --sim 9B3701AE…`) | **102 passed, 0 failed, 5 skipped.** Baseline 97/0/5, plus 5 new. |

After the full suites, `activities.contract` changed again; this touched only the activity's view (text moved out of links). The contract build, `check.sh` and `media.test.contract` on both hosts were rerun afterwards, all green.

**On the simulator** (iPhone 18 Pro, iOS 27.2), with a normal launch so the module really publishes. Evidence is in `now-playing/`.
- After Play, then Pause, then Home, the **Dynamic Island shows the Live Activity** in its compact form: waveform leading, pause glyph trailing (`ios-island-compact-paused.png`). Tapping it opens the app.
- **A real `audiostudio://fix` URL**, opened through the system and its "Open in…" alert, opened the episode at the docked Mark composer: "Fix · Eli · 0:11", "What should change?". It anchored at the player's heard moment (0:11), not the link's stale `at=3`, and paused there (`ios-fix-link-composer.png`).
- **Not captured.** This simulator's Control Center shows no media tile: only "Add Controls", Power and status, per its accessibility tree. The simulator can't be locked, and media keys can't be sent (`hardware-button` refuses on iOS simulators). So the system Now Playing UI itself isn't pictured. What it publishes is checked through the module's readback in `media.test.contract`. The Mac's menu-bar Now Playing wasn't exercised on the host, because a normal launch there would take the developer's media keys; the agent drive builds the same entry without assigning it.

**Live Activity placements** (Exact's gallery, `EXACT_WIDGET_GALLERY=1`, `agent ios activity episode`), light and dark:
- `activity-lockScreen-paused-{light,dark}.png`: waveform glyph, title, show, progress, "Paused · 0:12", Fix.
- `activity-lockScreen-playing-light.png`: the live timer.
- `activity-expanded-paused-{light,dark}.png`, `activity-compactLeading-…`, `activity-compactTrailing-…` (pause glyph), `activity-minimal-…`.

The gallery's lock-screen stand-in has a white background, so dark-scheme text is invisible there. On the real lock screen the system material is behind it, as the light renders show.

## Exact gaps met
Feedback is set to `never` on this machine (`feedback status`), so these are recorded here instead:
- **`data-privacy` needs an app.json declaration.** The reference's Live Activity section says a node "that says `data-privacy="public"`" is shown on a locked phone. It doesn't say the word must be declared in `app.json` `data` (`bake-undeclared-data`). Caltrain does declare it, but the docs don't.
- **No interactive controls in activities.** There are no App Intent buttons, so an activity can't hold play/pause or ±5.
- **No direct native-to-action event.** A native module can't send an event straight to an action. The working route is `context.changed(topic)`, plus a resource that `native.watch`es it, plus a keyed task. That works, but it needs a session id to ignore answers kept across launches.
- **`clock settle` runs a module's `context.after` callbacks.** It ran the scripted media commands all at once. `after(ms, coalescing: true)` is the documented way to keep a module timer out of settlement.
- **The gallery's lock-screen stand-in ignores `--scheme dark` for the background**, so dark text renders white-on-white.
- **An indeterminate `progress` never settles.** One on a route the test launches into keeps the agent from ever settling (`busy`), so no task runs. I replaced it with text.
