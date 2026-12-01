import Foundation
import MediaPlayer
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// The system's Now Playing entry for the one native player (lock screen,
// Control Center, the Dynamic Island's media view, AirPods, CarPlay and a
// Mac's menu bar and media keys), over `MPNowPlayingInfoCenter` and
// `MPRemoteCommandCenter`. Main thread only.
//
// The app says what each player source is (`describe`); the player's own
// snapshots say where it is (`observe`). An entry appears once that source
// has played, stays through pauses, follows an audition while one owns the
// player, and is cleared when the episode ends, the app forgets it, or the
// module goes. A snapshot republishes only on a change the system cannot
// extrapolate from the last elapsed time and rate (play, pause, a seek, a new
// duration or title), so the app's 100 ms status polls cost nothing here.
//
// Under the agent nothing is assigned and no command target is added, so a
// drive never takes a developer's media keys; `readback` reports what would
// have been published.
final class StudioNowPlaying {
    struct Item: Equatable { var source = "", title = "", artist = "", kind = "", episode = "" }
    private(set) var item = Item()
    private let publish: Bool
    private let perform: (String, Double?) -> Void
    private var engaged = ""
    private var info: [String: Any]?
    private var shown: (source: String, title: String, playing: Bool, at: Double, duration: Double, wall: Date)?
    private var targets: [(MPRemoteCommand, Any)] = []
    private var artwork: MPMediaItemArtwork?
    /// The last snapshot the player answered, so a new description publishes at once.
    private var last: [String: Any] = [:]
    /// Says the published entry changed (the module's `changed` topic).
    var changed: (() -> Void)?

    init(publish: Bool, perform: @escaping (String, Double?) -> Void) {
        self.publish = publish; self.perform = perform
    }

    func describe(_ next: Item) {
        if next.episode != item.episode { engaged = "" }
        item = next
        if next.source.isEmpty { clear(); return }
        observe(last, force: true)
    }

    func observe(_ snapshot: [String: Any], force: Bool = false) {
        last = snapshot
        let source = snapshot["source"] as? String ?? "", ready = snapshot["ready"] as? Bool ?? false
        let playing = snapshot["playing"] as? Bool ?? false
        let at = snapshot["at"] as? Double ?? 0, duration = snapshot["duration"] as? Double ?? 0
        // An audition's snapshots name its own source; only the source the
        // app described is published, and a mismatch (a switch in progress)
        // leaves the entry as it is rather than flicker.
        guard !item.source.isEmpty, source == item.source, ready, duration > 0 else { return }
        if playing { engaged = item.episode }
        guard engaged == item.episode, !engaged.isEmpty else { return }
        if item.kind == "episode", !playing, at >= duration - 0.05 { clear(); return }
        if !force, let shown, shown.source == source, shown.title == item.title, shown.playing == playing, abs(shown.duration - duration) < 0.001 {
            let expected = shown.at + (playing ? Date().timeIntervalSince(shown.wall) : 0)
            if abs(expected - at) < 0.75 { return }
        }
        var next: [String: Any] = [
            MPMediaItemPropertyTitle: item.title,
            MPMediaItemPropertyArtist: item.artist,
            MPMediaItemPropertyAlbumTitle: "Audio Studio",
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: min(max(at, 0), duration),
            MPNowPlayingInfoPropertyPlaybackRate: playing ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
        ]
        if let image = icon() { next[MPMediaItemPropertyArtwork] = image }
        info = next
        shown = (source, item.title, playing, at, duration, Date())
        if publish {
            let center = MPNowPlayingInfoCenter.default()
            center.nowPlayingInfo = next
            #if os(macOS)
            // "Must be set every time the app begins or halts playback" (MPNowPlayingInfoCenter.h).
            center.playbackState = playing ? .playing : .paused
            #endif
            commands(true)
        }
        changed?()
    }

    func clear() {
        let had = info != nil
        info = nil; shown = nil; engaged = ""
        if publish, had {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            #if os(macOS)
            MPNowPlayingInfoCenter.default().playbackState = .stopped
            #endif
            commands(false)
        }
        if had { changed?() }
    }

    func destroy() {
        clear()
        for (command, target) in targets { command.removeTarget(target) }
        targets = []
    }

    /// What is (or under the agent, would be) on the system's Now Playing.
    var readback: [String: Any] {
        guard let info else { return ["published": false, "title": "", "artist": "", "album": "", "duration": 0.0, "elapsed": 0.0, "rate": 0.0] }
        return ["published": true, "title": info[MPMediaItemPropertyTitle] ?? "", "artist": info[MPMediaItemPropertyArtist] ?? "",
                "album": info[MPMediaItemPropertyAlbumTitle] ?? "", "duration": info[MPMediaItemPropertyPlaybackDuration] ?? 0.0,
                "elapsed": info[MPNowPlayingInfoPropertyElapsedPlaybackTime] ?? 0.0, "rate": info[MPNowPlayingInfoPropertyPlaybackRate] ?? 0.0]
    }

    // MARK: - commands

    /// Play, pause and toggle; ±5 s skips, which the lock screen shows in the
    /// track buttons' place only while next and previous track are disabled;
    /// and the scrubber. Everything else is disabled so no control appears
    /// that the player ignores.
    private func commands(_ enabled: Bool) {
        let c = MPRemoteCommandCenter.shared()
        if targets.isEmpty, enabled {
            let handled: [(MPRemoteCommand, String)] = [(c.playCommand, "play"), (c.pauseCommand, "pause"), (c.togglePlayPauseCommand, "togglePlayPause")]
            for (command, name) in handled {
                targets.append((command, command.addTarget { [weak self] _ in self?.perform(name, nil); return .success }))
            }
            targets.append((c.skipForwardCommand, c.skipForwardCommand.addTarget { [weak self] e in
                self?.perform("skipForward", (e as? MPSkipIntervalCommandEvent)?.interval); return .success }))
            targets.append((c.skipBackwardCommand, c.skipBackwardCommand.addTarget { [weak self] e in
                self?.perform("skipBackward", (e as? MPSkipIntervalCommandEvent)?.interval); return .success }))
            targets.append((c.changePlaybackPositionCommand, c.changePlaybackPositionCommand.addTarget { [weak self] e in
                guard let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
                self?.perform("position", e.positionTime); return .success }))
        }
        let interval = [NSNumber(value: StudioRemoteIntent.skip)]
        if c.skipForwardCommand.preferredIntervals != interval { c.skipForwardCommand.preferredIntervals = interval }
        if c.skipBackwardCommand.preferredIntervals != interval { c.skipBackwardCommand.preferredIntervals = interval }
        for command in [c.playCommand, c.pauseCommand, c.togglePlayPauseCommand, c.skipForwardCommand, c.skipBackwardCommand, c.changePlaybackPositionCommand] {
            command.isEnabled = enabled
        }
        for command in [c.nextTrackCommand, c.previousTrackCommand, c.seekForwardCommand, c.seekBackwardCommand, c.stopCommand,
                        c.changePlaybackRateCommand, c.changeRepeatModeCommand, c.changeShuffleModeCommand,
                        c.likeCommand, c.dislikeCommand, c.bookmarkCommand, c.enableLanguageOptionCommand, c.disableLanguageOptionCommand] {
            command.isEnabled = false
        }
    }

    /// The app icon, drawn at whatever size the system asks for.
    private func icon() -> MPMediaItemArtwork? {
        if let artwork { return artwork }
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("assets/icon.png") else { return nil }
        #if os(macOS)
        guard let image = NSImage(contentsOf: url) else { return nil }
        artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        #else
        guard let image = UIImage(contentsOfFile: url.path) else { return nil }
        artwork = MPMediaItemArtwork(boundsSize: image.size) { size in
            UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        }
        #endif
        return artwork
    }
}
