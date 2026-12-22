import Foundation
import AVFoundation
import Darwin

// Single producer/single consumer. The audio callback only copies preallocated
// PCM and uses atomic counters: no file access, locks, dispatches or allocations.
// OSAtomic keeps the iOS 17 deployment target without a new package dependency.
//
// Counters, all ring indices that only grow: 0 read (consumer), 1 written, 2 limit,
// 3 underruns (consumer), 4 start (producer). `start` is where the current segment
// begins: a seek while the device runs caps the old segment where it was written,
// fills a new one after it and then publishes its start, instead of stopping the
// engine; the consumer drops whatever it had not played of the old one at its next
// callback. `limit` is the index the consumer never reads past, so a range end is
// sample exact even with audio already queued beyond it.
final class StudioAudioRing {
    let capacity = 8192
    let left: UnsafeMutablePointer<Float>
    let right: UnsafeMutablePointer<Float>
    private let state: UnsafeMutablePointer<Int32>
    init() {
        left = .allocate(capacity:capacity); right = .allocate(capacity:capacity)
        left.initialize(repeating:0,count:capacity); right.initialize(repeating:0,count:capacity)
        state = .allocate(capacity:5); state.initialize(repeating:0,count:5)
    }
    deinit { left.deallocate(); right.deallocate(); state.deallocate() }
    func load(_ index:Int) -> Int32 { OSAtomicAdd32Barrier(0,state.advanced(by:index)) }
    var read: Int { Int(load(0)) }
    var written: Int { Int(load(1)) }
    var limit: Int { Int(load(2)) }
    var underruns: Int { Int(load(3)) }
    var start: Int { Int(load(4)) }
    /// Indices stay far below Int32's range: a segment past this restarts from zero with the device stopped.
    static let fresh = 1 << 30
    // Only with the audio device stopped and the producer on its serial queue.
    func reset(limit:Int) {
        state[0] = 0; state[1] = 0; state[2] = Int32(limit); state[3] = 0; state[4] = 0
        OSMemoryBarrier()
    }
    // Producer only: the sole writer of `limit` and `start`.
    private func store(_ index:Int,_ value:Int) { OSAtomicAdd32Barrier(Int32(value)-load(index),state.advanced(by:index)) }
    func setLimit(_ index:Int) { store(2,index) }
    /// Producer only, while the device may be running: the segment filled from `start`
    /// becomes the one played. Publish the start before extending the limit.
    func publish(start:Int,limit:Int) { store(4,start); store(2,limit) }
    /// Room the producer may fill: frames not yet consumed include any old segment's.
    var room: Int { capacity-(written-read) }
    func append(_ buffer:AVAudioPCMBuffer) {
        let write = written, count = Int(buffer.frameLength)
        precondition(count <= capacity-(write-read))
        let offset = write%capacity, first = min(count,capacity-offset)
        left.advanced(by:offset).update(from:buffer.floatChannelData![0],count:first)
        right.advanced(by:offset).update(from:buffer.floatChannelData![1],count:first)
        if first < count {
            left.update(from:buffer.floatChannelData![0].advanced(by:first),count:count-first)
            right.update(from:buffer.floatChannelData![1].advanced(by:first),count:count-first)
        }
        OSAtomicAdd32Barrier(Int32(count),state.advanced(by:1))
    }
    func consume(_ count:Int, into list:UnsafeMutablePointer<AudioBufferList>) -> Int {
        // A consumer that sees a new limit must see the corresponding start.
        // Otherwise a single callback could join audio from two different seeks.
        let limit = self.limit, start = self.start
        var read = self.read
        if start > read { OSAtomicAdd32Barrier(Int32(start-read),state); read = start }
        let available = max(0,min(written,limit)-read), used = min(count,available)
        let buffers = UnsafeMutableAudioBufferListPointer(list)
        let offset = read%capacity, first = min(used,capacity-offset)
        for channel in 0..<min(2,buffers.count) {
            guard let raw = buffers[channel].mData else { continue }
            let output = raw.assumingMemoryBound(to:Float.self), source = channel == 0 ? left : right
            output.update(from:source.advanced(by:offset),count:first)
            if first < used { output.advanced(by:first).update(from:source,count:used-first) }
            if used < count { output.advanced(by:used).update(repeating:0,count:count-used) }
        }
        OSAtomicAdd32Barrier(Int32(used),state)
        if used < count && read+used < limit { OSAtomicIncrement32Barrier(state.advanced(by:3)) }
        return used
    }
}

// What a system media command (the lock screen, Control Center, headphones,
// a Mac's media keys) asks of the player, as absolute targets: a toggle names
// the state it leads to and a skip the position it lands on, so applying the
// same command twice (natively, then again from the app's reconciliation)
// cannot undo it.
struct StudioRemoteIntent: Equatable {
    var play: Bool? = nil
    var seek: Double? = nil
    static let skip = 5.0
    static func resolve(_ command:String,value:Double?,playing:Bool,at:Double,duration:Double) -> StudioRemoteIntent? {
        let clamp = { (t:Double) in max(0,min(duration,t)) }
        switch command {
        case "play": return StudioRemoteIntent(play:true)
        case "pause": return StudioRemoteIntent(play:false)
        case "togglePlayPause": return StudioRemoteIntent(play:!playing)
        case "skipForward": return StudioRemoteIntent(seek:clamp(at+(value.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? skip)))
        case "skipBackward": return StudioRemoteIntent(seek:clamp(at-(value.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? skip)))
        case "position":
            guard let value, value.isFinite else { return nil }
            return StudioRemoteIntent(seek:clamp(value))
        default: return nil
        }
    }
}

final class StudioLiveAudio {
    let queue = DispatchQueue(label:"gg.j1philli.audio.live",qos:.userInteractive)
    let storage: StudioAudioEngine
    private let output = AVAudioEngine()
    private let ring = StudioAudioRing()
    private var sourceNode: AVAudioSourceNode?
    private var producer: DispatchSourceTimer?
    /// Whether the producer's timer runs: only while the device takes audio. Paused, the ring is already full.
    private var ticking = false
    // Recordings convert here, ahead of `queue`, so an episode or take that still needs it never holds up Pause,
    // a seek or the audio now playing.
    private let preparing = DispatchQueue(label:"gg.j1philli.audio.prepare",qos:.userInitiated)
    private var wanted = ""
    /// Counts the changes of episode asked for, on `queue`; a conversion reads it to learn it was left.
    private var turn = 0
    private let turnLock = NSLock()
    // The episode a configure in preparation will replace this one with: media commands wait for it.
    private var incoming = ""
    private var notifications: [NSObjectProtocol] = []
    private var mix: StudioAudioEngine.Mix?
    private var source = "", structure = "", error = ""
    private var base: Int64 = 0
    // The ring index where `base` is: the producer's segment, published to the device once filled.
    private var segment = 0
    private var playing = false
    private var revision = 0
    private var limitFrame: Int64 = 0
    private var generation = 0
    private var lastSeek = -1.0
    private var latestTicket = 0.0
    // A system media command's seek, until the app's own transport repeats it
    // with a new seek counter: that repeat is acknowledged without resetting
    // the graph, so the audio does not jump back by the round trip's length.
    private var remoteSeekAt: Double?
    // The source this process last started playing: a moment only it has is one someone heard.
    private var played = ""
    #if os(iOS)
    // The playback category and activation are set once, not on every Play or seek; an
    // interruption, a route change or a failed start sets them again on the next start.
    private var sessionReady = false
    #endif
    /// How many times the audio device was started: a seek, scrub or take switch while
    /// playing keeps it running. Read on `queue` (the executable's checks).
    private(set) var deviceStarts = 0
    // Called on `queue` after every command with the snapshot it answered.
    var observe: (([String:Any]) -> Void)?
    init(storage:StudioAudioEngine) { self.storage = storage }
    deinit {
        producer?.cancel(); output.stop()
        for token in notifications { NotificationCenter.default.removeObserver(token) }
    }
    private func graph() {
        guard sourceNode == nil else { return }
        let ring = self.ring
        let node = AVAudioSourceNode(format:storage.format) { silence,_,frames,list in
            let used = ring.consume(Int(frames),into:list)
            silence.pointee = ObjCBool(used == 0)
            return noErr
        }
        output.attach(node); output.connect(node,to:output.mainMixerNode,format:storage.format)
        // A test or agent drive (EXACT_AGENT=1, never set in a build that ships) plays silently: the same
        // engine runs and reports positions, but this machine's speakers stay quiet.
        output.mainMixerNode.outputVolume = ProcessInfo.processInfo.environment["EXACT_AGENT"] == "1" ? 0 : 1; sourceNode = node
        let timer = DispatchSource.makeTimerSource(queue:queue)
        timer.schedule(deadline:.distantFuture)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            produce()
            if !playing, !output.isRunning { tick(false) }
        }
        timer.resume(); producer = timer
        notifications.append(NotificationCenter.default.addObserver(forName:.AVAudioEngineConfigurationChange,object:output,queue:nil) { [weak self] _ in
            self?.queue.async { [weak self] in
                guard let self else { return }
                #if os(iOS)
                self.sessionReady = false
                #endif
                guard self.playing, !self.output.isRunning else { return }
                self.playing = false; self.error = "Audio route changed. Press Play to resume."
            }
        })
        #if os(iOS)
        notifications.append(NotificationCenter.default.addObserver(forName:AVAudioSession.interruptionNotification,object:nil,queue:nil) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, raw == AVAudioSession.InterruptionType.began.rawValue else { return }
            self?.queue.async { [weak self] in
                guard let self else { return }; self.output.pause(); self.playing = false; self.sessionReady = false
                self.error = "Audio was interrupted. Press Play to resume."
            }
        })
        #endif
    }
    private func tick(_ on:Bool) {
        guard on != ticking, let producer else { return }
        ticking = on
        if on { producer.schedule(deadline:.now(),repeating:.milliseconds(5),leeway:.milliseconds(1)) } else { producer.schedule(deadline:.distantFuture) }
    }
    // `base` is the timeline frame at the ring segment's start. Before the device's next
    // callback reaches a fresh segment, the position is its first frame: the seek target.
    private var frame: Int64 { min(limitFrame,base+Int64(max(0,ring.read-segment))) }
    /// Moves the playhead to `at` (seconds, clamped to the limit). A running device keeps
    /// running: a new ring segment replaces the queued audio at its next callback (one
    /// buffer, ~12 ms), instead of a stop, start and session setup per seek. A stopped
    /// device restarts its counters.
    private func reset(_ at:Double) {
        base = max(0,min(limitFrame,Int64((at*StudioAudioEngine.rate).rounded())))
        let frames = Int(max(0,limitFrame-base))
        if output.isRunning && ring.written < StudioAudioRing.fresh {
            // The old segment ends where it was written (the device keeps playing it meanwhile);
            // the new one is filled before the device can reach it, so a seek never starves.
            segment = ring.written; ring.setLimit(min(segment,ring.limit)); produce()
            ring.publish(start:segment,limit:segment+frames); return
        }
        let resume = output.isRunning
        output.pause(); ring.reset(limit:frames); segment = 0
        if resume {
            produce()
            do { try output.start() } catch { playing = false; self.error = error.localizedDescription }
        }
    }
    /// A new end (a review range, or the episode's own) without moving the playhead: the
    /// consumer stops at it exactly, and audio already queued past it stays valid for a later, longer limit.
    private func setLimit(_ frames:Int64) {
        guard frames != limitFrame else { return }
        limitFrame = frames
        ring.setLimit(segment+Int(max(0,limitFrame-base)))
    }
    /// `ahead`: frames queued before the device reaches them. ~50–70 ms of future decisions
    /// (a gain change is heard that late); no whole-episode PCM allocation. An old segment
    /// the device has not dropped yet still takes room.
    private func produce(ahead target:Int = 2048) {
        guard let mix, error.isEmpty else { return }
        do {
            let start = segment
            while ring.written-max(ring.read,start) < target {
                let at = base+Int64(ring.written-start), count = Int(min(1024,limitFrame-at,Int64(ring.room)))
                if count <= 0 { break }
                mix.peak = 0; mix.clipped = 0
                ring.append(try mix.fill(at:at,count:count,smoothing:true))
            }
        } catch { self.error = error.localizedDescription; output.pause(); playing = false }
    }
    private func start() throws {
        guard mix != nil else { throw storage.fail("Prepare an episode before playing.") }
        error = ""; graph(); produce()
        guard error.isEmpty else { throw storage.fail(error) }
        if !output.isRunning {
            #if os(iOS)
            if !sessionReady { try activate() }
            do { output.prepare(); try output.start() }
            catch {
                // The session may have been taken without a notification: set it up again once.
                sessionReady = false; try activate(); output.prepare(); try output.start()
            }
            #else
            output.prepare(); try output.start()
            #endif
            deviceStarts += 1
        }
        playing = true; played = source; tick(true)
    }
    #if os(iOS)
    private func activate() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback,mode:.default)
        try? session.setPreferredIOBufferDuration(0.012)
        try session.setActive(true); sessionReady = true
    }
    #endif
    private func snapshot(_ ticket:Double) -> [String:Any] {
        if mix != nil, frame >= limitFrame, playing { output.pause(); playing = false }
        let buffered = max(0,min(ring.written,ring.limit)-max(ring.read,segment))
        return ["ok":error.isEmpty,"error":error,"source":source,"ready":mix != nil,"playing":playing,"at":Double(frame)/StudioAudioEngine.rate,"duration":mix?.duration ?? 0,"underruns":ring.underruns,"buffered":Double(buffered)/StudioAudioEngine.rate,"peak":Double(mix?.peak ?? 0),"clipped":mix?.clipped ?? 0,"generation":generation,"ticket":ticket]
    }
    /// Claims a command's ticket: an intent older than the latest is refused. True when it is a new intent.
    private func claim(_ request:[String:Any]) throws -> Bool {
        guard request["command"] as? String != "status", let intent = request["ticket"] as? Double else { return true }
        guard intent.isFinite, intent >= 0 else { throw storage.fail("Invalid playback ticket.") }
        guard intent >= latestTicket else { throw storage.fail("This playback command was superseded.") }
        defer { latestTicket = intent }
        return intent > latestTicket
    }
    func request(_ request:[String:Any],reply:@escaping ([String:Any])->Void) {
        queue.async { [self] in
            guard request["command"] as? String == "configure", let source = request["source"] as? String,
                  let clips = (request["spec"] as? [String:Any])?["clips"] as? [[String:Any]] else {
                let answer = command(request); observe?(answer); reply(answer); return
            }
            // A preparation takes its place among the commands when it arrives, not when its recordings are
            // converted: a Pause sent meanwhile is answered at once and does not refuse it.
            do { _ = try claim(request) }
            catch {
                let answer = snapshot(request["ticket"] as? Double ?? 0).merging(["ok":false,"error":error.localizedDescription]) { _,new in new }
                observe?(answer); reply(answer); return
            }
            // Only another episode ends a preparation: a later arrangement of the same one uses its conversions.
            turnLock.lock(); if wanted != source { wanted = source; turn += 1 }; let mine = turn; turnLock.unlock()
            // Another episode silences this one at once. The same episode plays on until its next arrangement is ready.
            if self.source != source { output.pause(); playing = false; incoming = source } else { incoming = "" }
            preparing.async { [self] in
                storage.prepare(clips.compactMap { $0["src"] as? String }) {
                    self.turnLock.lock(); defer { self.turnLock.unlock() }
                    return self.turn != mine
                }
                queue.async { [self] in
                    let answer: [String:Any]
                    if turn == mine {
                        answer = command(request,claimed:true)
                        if incoming == source { incoming = "" }
                    } else {
                        // What is not converted yet stays so. The reply names the episode it was for.
                        answer = snapshot(request["ticket"] as? Double ?? 0).merging(["ok":false,"error":"This playback command was superseded.","source":source]) { _,new in new }
                    }
                    observe?(answer); reply(answer)
                }
            }
        }
    }
    /// The source, position and play state now, on `queue`; `heard` once that source has played
    /// in this process (a player freshly prepared at launch has no moment of its own).
    func moment() -> (source:String,at:Double,playing:Bool,heard:Bool) {
        (mix == nil ? "" : source,Double(frame)/StudioAudioEngine.rate,playing,mix != nil && played == source)
    }
    /// A system media command applied at once, on `queue`, without a ticket: the
    /// app may be suspended or in the background and learns of it afterwards.
    /// A play or seek also lifts a range's end, as the app's own Play and seek
    /// do (`selectionOnly = false`). Nil when there is no episode to act on.
    func remote(_ name:String,value:Double?) -> (intent:StudioRemoteIntent,snapshot:[String:Any])? {
        guard let mix, incoming.isEmpty else { return nil }
        let at = Double(frame)/StudioAudioEngine.rate
        guard let intent = StudioRemoteIntent.resolve(name,value:value,playing:playing,at:at,duration:mix.duration) else { return nil }
        do {
            if intent.play == false { output.pause(); playing = false }
            if intent.play == true { setLimit(mix.frames); error = ""; produce() }
            if let target = intent.seek {
                // While playing, the device keeps running; a skip to the end stops there
                // (the snapshot below parks it) and only a later explicit play replays.
                limitFrame = mix.frames; error = ""; reset(target); produce(); remoteSeekAt = target
            }
            if intent.play == true, !playing || !output.isRunning || frame >= limitFrame {
                if frame >= limitFrame { reset(0) }
                try start()
            }
        } catch { self.error = error.localizedDescription; output.pause(); playing = false }
        return (intent,snapshot(0))
    }
    // Serialized on queue, and also called by the native executable's checks.
    // `claimed`: the ticket was taken when the command arrived.
    func command(_ request:[String:Any],claimed:Bool = false) -> [String:Any] {
        let ticket = request["ticket"] as? Double ?? 0
        do {
            // Native effects must honor intent order, not asynchronous preparation order.
            // Status never claims the engine; untagged gain previews still use source/revision.
            // A ticket above every earlier one is a new intent; the same ticket again is a repeat
            // (a reconciliation, or a reply to a preparation), which never restarts an ended episode.
            let fresh = try claimed || claim(request)
            switch request["command"] as? String {
            case "configure":
                guard let source = request["source"] as? String, !source.isEmpty, let spec = request["spec"] as? [String:Any], let clips = spec["clips"] as? [[String:Any]] else { throw storage.fail("No episode to prepare.") }
                let identity: [String:Any] = ["duration":spec["duration"] ?? 0,"origin":spec["origin"] ?? 0,"master":spec["master"] ?? 1,"speech":spec["speech"] ?? [],"clips":clips.map { entry in entry.filter { $0.key != "gain" } }]
                let encoded = try JSONSerialization.data(withJSONObject:identity,options:[.sortedKeys])
                let key = storage.digest(String(decoding:encoded,as:UTF8.self))
                if self.source == source, structure == key, let mix {
                    try mix.gains(clips,engine:storage)
                } else {
                    let sameOwner = self.source == source
                    let resume = sameOwner && playing
                    // The next arrangement (a switched take, an edit) is prepared while the current
                    // one keeps playing; a playing same-owner rebuild then continues on the running
                    // device from the frame reached meanwhile, without a stop, start or session setup.
                    // Playing on, the current arrangement queues ~140 ms to cover the preparation.
                    if resume { produce(ahead:6144) } else { output.pause(); playing = false }
                    let prepared: StudioAudioEngine.Mix
                    do { prepared = try StudioAudioEngine.Mix(engine:storage,spec:spec,reusing:mix) }
                    catch { output.pause(); playing = false; mix = nil; structure = ""; self.source = source; throw error }
                    let position = sameOwner ? Double(frame)/StudioAudioEngine.rate : 0
                    mix = prepared; limitFrame = prepared.frames; self.source = source; structure = key; generation += 1; error = ""; if !sameOwner { lastSeek = -1; remoteSeekAt = nil }
                    reset(position); graph(); produce()
                    if resume { try start() }
                }
                revision = request["revision"] as? Int ?? 0
            case "pause":
                // A missing/failed graph is already silent. Acknowledge that state
                // so an explicit source preview does not depend on its readiness.
                // A current park intent silences the one native owner, even while the UI's
                // next target is preparing. Its reply preserves the actual source and frame.
                output.pause(); playing = false
                return snapshot(ticket).merging(["ok":true,"error":""]) { _,new in new }
            case "transport", "play", "seek", "gain", "status":
                guard request["source"] as? String == source, mix != nil else { throw storage.fail("This episode is still preparing.") }
                switch request["command"] as? String {
                case "transport":
                    guard let desired = request["paused"] as? Bool, let seek = request["seek"] as? Double,
                          let at = request["at"] as? Double, at.isFinite, at >= 0 else { throw storage.fail("Invalid transport request.") }
                    // Hardware commands have already taken effect on this queue. Even
                    // when multiple skips landed before the UI replied, advance only
                    // its counter and report the latest position and play state.
                    if request["acknowledgeMedia"] as? Bool == true {
                        lastSeek = seek; remoteSeekAt = nil
                        break
                    }
                    let boundary = request["end"] as? Double ?? mix!.duration
                    guard boundary.isFinite, boundary >= 0 else { throw storage.fail("Invalid range end.") }
                    let nextLimit = min(mix!.frames,Int64((boundary*StudioAudioEngine.rate).rounded()))
                    var moved = false
                    // The app's repeat of a system media seek: acknowledged where the audio already is.
                    if seek != lastSeek, let remote = remoteSeekAt, abs(remote-at) < 0.002, limitFrame == nextLimit {
                        lastSeek = seek; remoteSeekAt = nil; moved = true
                    }
                    if seek != lastSeek {
                        // Publish the new end with the new position. Extending the old
                        // range first would briefly make its queued audio playable.
                        limitFrame = nextLimit; error = ""; reset(at); produce()
                        lastSeek = seek; remoteSeekAt = nil; moved = true
                    } else if limitFrame != nextLimit {
                        setLimit(nextLimit); error = ""; produce(); remoteSeekAt = nil
                    }
                    if desired { output.pause(); playing = false }
                    else if !playing || !output.isRunning || frame >= limitFrame {
                        // Only a new Play, with no seek of its own, replays an ended episode. A seek
                        // (or scrub, or skip) that lands on the end stops there, and a repeated
                        // control (the same ticket again) cannot restart it.
                        if frame >= limitFrame && limitFrame == mix!.frames && fresh && !moved { reset(0) }
                        if frame < limitFrame { try start() } else { output.pause(); playing = false }
                    }
                case "play":
                    if let at = request["at"] as? Double, at.isFinite, abs(at-Double(frame)/StudioAudioEngine.rate) > 0.05 { reset(at); produce() }
                    if frame >= mix!.frames { reset(0); produce() }
                    try start()
                case "seek":
                    guard let at = request["at"] as? Double, at.isFinite, at >= 0 else { throw storage.fail("Choose a valid listening position.") }
                    reset(at); error = ""; produce()
                    if playing && frame >= limitFrame { output.pause(); playing = false }
                case "gain":
                    guard let id = request["id"] as? String, let gain = request["gain"] as? Double else { throw storage.fail("Choose a valid volume.") }
                    if let requested = request["revision"] as? Int, requested != revision { break }
                    try mix!.gain(id,gain,engine:storage)
                default: break
                }
            default: throw storage.fail("Unknown playback command.")
            }
        } catch { return snapshot(ticket).merging(["ok":false,"error":error.localizedDescription]) { _,new in new } }
        return snapshot(ticket)
    }
}
