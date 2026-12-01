import Foundation
import AVFoundation
import Darwin

// Single producer/single consumer. The audio callback only copies preallocated
// PCM and uses atomic counters: no file access, locks, dispatches or allocations.
// OSAtomic keeps the iOS 17 deployment target without a new package dependency.
final class StudioAudioRing {
    let capacity = 8192
    let left: UnsafeMutablePointer<Float>
    let right: UnsafeMutablePointer<Float>
    private let state: UnsafeMutablePointer<Int32>
    init() {
        left = .allocate(capacity:capacity); right = .allocate(capacity:capacity)
        left.initialize(repeating:0,count:capacity); right.initialize(repeating:0,count:capacity)
        state = .allocate(capacity:4); state.initialize(repeating:0,count:4)
    }
    deinit { left.deallocate(); right.deallocate(); state.deallocate() }
    func load(_ index:Int) -> Int32 { OSAtomicAdd32Barrier(0,state.advanced(by:index)) }
    var read: Int { Int(load(0)) }
    var written: Int { Int(load(1)) }
    var underruns: Int { Int(load(3)) }
    // Only with the audio engine stopped and the producer on its serial queue.
    func reset(limit:Int) {
        state[0] = 0; state[1] = 0; state[2] = Int32(limit); state[3] = 0
    }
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
        let read = self.read, available = max(0,written-read), used = min(count,available)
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
        if used < count && read+used < Int(load(2)) { OSAtomicIncrement32Barrier(state.advanced(by:3)) }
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
    private var notifications: [NSObjectProtocol] = []
    private var mix: StudioAudioEngine.Mix?
    private var source = "", structure = "", error = ""
    private var base: Int64 = 0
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
        timer.schedule(deadline:.now(),repeating:.milliseconds(5),leeway:.milliseconds(1))
        timer.setEventHandler { [weak self] in self?.produce() }; timer.resume(); producer = timer
        notifications.append(NotificationCenter.default.addObserver(forName:.AVAudioEngineConfigurationChange,object:output,queue:nil) { [weak self] _ in
            self?.queue.async { [weak self] in
                guard let self, self.playing, !self.output.isRunning else { return }
                self.playing = false; self.error = "Audio route changed. Press Play to resume."
            }
        })
        #if os(iOS)
        notifications.append(NotificationCenter.default.addObserver(forName:AVAudioSession.interruptionNotification,object:nil,queue:nil) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, raw == AVAudioSession.InterruptionType.began.rawValue else { return }
            self?.queue.async { [weak self] in
                guard let self else { return }; self.output.pause(); self.playing = false
                self.error = "Audio was interrupted. Press Play to resume."
            }
        })
        #endif
    }
    private var frame: Int64 { min(limitFrame,base+Int64(ring.read)) }
    private func reset(_ at:Double) {
        output.stop()
        base = max(0,min(limitFrame,Int64((at*StudioAudioEngine.rate).rounded())))
        ring.reset(limit:Int(max(0,limitFrame-base)))
    }
    private func produce() {
        guard let mix, error.isEmpty else { return }
        do {
            // At most ~70 ms of future decisions. No whole-episode PCM allocation.
            var ahead = ring.written-ring.read
            while ahead < 2048 {
                let at = base+Int64(ring.written), count = Int(min(1024,limitFrame-at))
                if count <= 0 { break }
                mix.peak = 0; mix.clipped = 0
                ring.append(try mix.fill(at:at,count:count,smoothing:true)); ahead += count
            }
        } catch { self.error = error.localizedDescription; output.pause(); playing = false }
    }
    private func start() throws {
        guard mix != nil else { throw storage.fail("Prepare an episode before playing.") }
        error = ""; graph(); produce()
        guard error.isEmpty else { throw storage.fail(error) }
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback,mode:.default)
        try? session.setPreferredIOBufferDuration(0.012)
        try session.setActive(true)
        #endif
        output.prepare(); try output.start(); playing = true; played = source
    }
    private func snapshot(_ ticket:Double) -> [String:Any] {
        if mix != nil, frame >= limitFrame, playing { output.pause(); playing = false }
        return ["ok":error.isEmpty,"error":error,"source":source,"ready":mix != nil,"playing":playing,"at":Double(frame)/StudioAudioEngine.rate,"duration":mix?.duration ?? 0,"underruns":ring.underruns,"buffered":Double(ring.written-ring.read)/StudioAudioEngine.rate,"peak":Double(mix?.peak ?? 0),"clipped":mix?.clipped ?? 0,"generation":generation,"ticket":ticket]
    }
    func request(_ request:[String:Any],reply:@escaping ([String:Any])->Void) {
        queue.async { [self] in let answer = command(request); observe?(answer); reply(answer) }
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
        guard let mix else { return nil }
        let at = Double(frame)/StudioAudioEngine.rate
        guard let intent = StudioRemoteIntent.resolve(name,value:value,playing:playing,at:at,duration:mix.duration) else { return nil }
        do {
            if intent.play == false { output.pause(); playing = false }
            if intent.play == true || intent.seek != nil, limitFrame != mix.frames {
                limitFrame = mix.frames; reset(at); error = ""; produce()
            }
            if let target = intent.seek {
                let resume = playing; reset(target); error = ""; produce(); remoteSeekAt = target
                if resume { try start() }
            }
            if intent.play == true, !output.isRunning {
                if frame >= limitFrame { reset(0) }
                try start()
            }
        } catch { self.error = error.localizedDescription; output.pause(); playing = false }
        return (intent,snapshot(0))
    }
    // Serialized on queue, and also called by the native executable's checks.
    func command(_ request:[String:Any]) -> [String:Any] {
        let ticket = request["ticket"] as? Double ?? 0
        do {
            // Native effects must honor intent order, not asynchronous preparation order.
            // Status never claims the engine; untagged gain previews still use source/revision.
            if request["command"] as? String != "status", let intent = request["ticket"] as? Double {
                guard intent.isFinite, intent >= 0 else { throw storage.fail("Invalid playback ticket.") }
                guard intent >= latestTicket else { throw storage.fail("This playback command was superseded.") }
                latestTicket = intent
            }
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
                    let position = sameOwner ? Double(frame)/StudioAudioEngine.rate : 0
                    let resume = self.source == source && playing
                    output.stop(); playing = false
                    let prepared: StudioAudioEngine.Mix
                    do { prepared = try StudioAudioEngine.Mix(engine:storage,spec:spec) }
                    catch { mix = nil; structure = ""; self.source = source; throw error }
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
                    let boundary = request["end"] as? Double ?? mix!.duration
                    guard boundary.isFinite, boundary >= 0 else { throw storage.fail("Invalid range end.") }
                    let nextLimit = min(mix!.frames,Int64((boundary*StudioAudioEngine.rate).rounded()))
                    if seek != lastSeek, let remote = remoteSeekAt, abs(remote-at) < 0.002, limitFrame == nextLimit {
                        lastSeek = seek; remoteSeekAt = nil
                    }
                    if seek != lastSeek || limitFrame != nextLimit {
                        let position = seek != lastSeek ? at : Double(frame)/StudioAudioEngine.rate
                        limitFrame = nextLimit; reset(position); error = ""; produce(); lastSeek = seek; remoteSeekAt = nil
                    }
                    if desired { output.pause(); playing = false }
                    else if !output.isRunning {
                        if frame >= limitFrame && limitFrame == mix!.frames { reset(0) }
                        if frame < limitFrame { try start() } else { playing = false }
                    }
                case "play":
                    if let at = request["at"] as? Double, at.isFinite, abs(at-Double(frame)/StudioAudioEngine.rate) > 0.05 { reset(at) }
                    if frame >= (mix?.frames ?? 0) { reset(0) }
                    try start()
                case "seek":
                    guard let at = request["at"] as? Double, at.isFinite, at >= 0 else { throw storage.fail("Choose a valid listening position.") }
                    let resume = playing; reset(at); error = ""; produce(); if resume { try start() }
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
