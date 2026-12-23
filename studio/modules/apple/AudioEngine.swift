import Foundation
import AVFoundation
import CryptoKit
import JavaScriptCore

// No UI or Exact dependency: this is also exercised by the executable audio tests.
final class StudioAudioEngine {
    static let rate = 44100.0
    private let normalizationRegistry = NSLock()
    private var normalizationLocks: [String:NSLock] = [:]
    let data: URL
    let assets: URL
    let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2)!
    init(data: URL, assets: URL) { self.data = data; self.assets = assets }
    private let lengthLock = NSLock()
    private var lengths: [String:(size:Int,modified:Date,frames:Int64)] = [:]
    /// A normalized file's frame count, remembered by path, size and modification date, so a
    /// rebuilt arrangement (a switched take, an edit) does not open every recording again.
    func frameLength(_ url: URL) throws -> Int64 {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attributes[.size] as? NSNumber)?.intValue ?? -1, modified = attributes[.modificationDate] as? Date ?? .distantPast
        lengthLock.lock()
        if let known = lengths[url.path], known.size == size, known.modified == modified { lengthLock.unlock(); return known.frames }
        lengthLock.unlock()
        let frames = try AVAudioFile(forReading: url).length
        lengthLock.lock(); lengths[url.path] = (size, modified, frames); lengthLock.unlock()
        return frames
    }
    struct Failure: LocalizedError { let message: String; var errorDescription: String? { message } }
    func fail(_ message: String) -> Failure { Failure(message: message) }
    /// The sample rates a generated voice line may be stored at (service/voice-format.ts): older lines are
    /// 24 kHz, DEV-48 lines 44.1 kHz. One episode may hold both; normalization brings each to 44.1 kHz stereo.
    static let voiceRates: Set<Double> = [24000, 44100, 48000]
    /// Whether a downloaded file has a generated voice line's format: mono 16-bit linear PCM at a voice rate.
    static func isVoiceLine(_ format: AVAudioFormat) -> Bool {
        voiceRates.contains(format.sampleRate) && format.channelCount == 1 &&
            format.streamDescription.pointee.mFormatID == kAudioFormatLinearPCM &&
            format.streamDescription.pointee.mBitsPerChannel == 16
    }
    func digest(_ text: String) -> String { SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined() }
    func resolve(_ path: String) throws -> URL {
        let root: URL, relative: String
        if path.hasPrefix("app:/data/") { root = data; relative = String(path.dropFirst(10)) }
        else if path.hasPrefix("assets/") { root = assets; relative = String(path.dropFirst(7)) }
        else { throw fail("Only local session audio can be opened.") }
        // Check the relative path's own segments instead of comparing standardized paths: on a device the
        // data directory lives under /private/var, which iOS shortens to /var only for paths that already
        // exist, so a file about to be created in a new folder (recordings/) would look like it escaped.
        let segments = relative.split(separator: "/", omittingEmptySubsequences: false)
        guard !relative.isEmpty, segments.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw fail("Invalid audio path.") }
        return root.appendingPathComponent(relative)
    }
    func directory(_ name: String) throws -> URL {
        let url = data.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
    func normalize(_ input: URL, to output: URL, cancelled:()->Bool = { false }) throws {
        let source = try AVAudioFile(forReading: input)
        let duration = Double(source.length) / source.processingFormat.sampleRate
        guard duration >= 0.05, duration <= 7200, source.processingFormat.channelCount <= 2 else {
            throw fail("Use a mono or stereo recording between 0.05 seconds and 2 hours.")
        }
        guard let converter = AVAudioConverter(from: source.processingFormat, to: format),
              let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096) else { throw fail("This recording cannot be converted.") }
        // DEV-48: the best sample-rate converter (a 24 kHz voice line keeps its top octave up to 12 kHz instead
        // of losing 8 dB at 11 kHz). Same-rate sources (44.1 kHz music) are not resampled and stay bit-exact.
        converter.sampleRateConverterQuality = AVAudioQuality.max.rawValue
        converter.sampleRateConverterAlgorithm = AVSampleRateConverterAlgorithm_Mastering
        let temporary = output.deletingPathExtension().appendingPathExtension("partial.wav")
        defer { try? FileManager.default.removeItem(at: temporary) }
        do {
            let target = try AVAudioFile(forWriting: temporary, settings: [AVFormatIDKey:kAudioFormatLinearPCM, AVSampleRateKey:Self.rate, AVNumberOfChannelsKey:2, AVLinearPCMBitDepthKey:16, AVLinearPCMIsFloatKey:false, AVLinearPCMIsBigEndianKey:false])
            // DEV-48: on iOS the mastering converter stops short of its filter's tail at the end of the stream (33
            // frames from 24 kHz), so a clip to a line's end no longer fits its source. Silence fed past the end lets
            // it finish, and the output is cut to the source's length at 44.1 kHz: byte-identical on iOS and macOS.
            let expected = AVAudioFramePosition((Double(source.length) * Self.rate / source.processingFormat.sampleRate).rounded(.down)),
                pad = AVAudioFrameCount(source.processingFormat.sampleRate / 10)
            var ended = false, padded: AVAudioFrameCount = 0, written: AVAudioFramePosition = 0
            while !ended {
                if cancelled() { throw fail("Audio preparation cancelled.") }
                var conversionError: NSError?, readError: Error?
                let status = converter.convert(to: converted, error: &conversionError) { frames, outStatus in
                    if source.framePosition >= source.length {
                        guard padded < pad, let silence = AVAudioPCMBuffer(pcmFormat: source.processingFormat, frameCapacity: min(frames, pad - padded)) else { outStatus.pointee = .endOfStream; return nil }
                        silence.frameLength = silence.frameCapacity
                        for buffer in UnsafeMutableAudioBufferListPointer(silence.mutableAudioBufferList) { if let data = buffer.mData { memset(data, 0, Int(buffer.mDataByteSize)) } }
                        padded += silence.frameLength; outStatus.pointee = .haveData; return silence
                    }
                    guard let input = AVAudioPCMBuffer(pcmFormat: source.processingFormat, frameCapacity: frames) else { outStatus.pointee = .noDataNow; return nil }
                    do { try source.read(into: input, frameCount: frames); outStatus.pointee = input.frameLength > 0 ? .haveData : .endOfStream; return input }
                    catch { readError = error; outStatus.pointee = .endOfStream; return nil }
                }
                if let error = readError ?? conversionError { throw error }
                converted.frameLength = AVAudioFrameCount(max(0, min(Int64(converted.frameLength), expected - written)))
                if converted.frameLength > 0 { try target.write(from: converted); written += Int64(converted.frameLength) }
                if written >= expected { break }
                switch status {
                case .endOfStream: ended = true
                case .error: throw fail("Audio conversion failed.")
                case .inputRanDry: if source.framePosition >= source.length && padded >= pad { ended = true }
                default: break
                }
            }
        }
        if FileManager.default.fileExists(atPath: output.path) { try FileManager.default.removeItem(at: output) }
        try FileManager.default.moveItem(at: temporary, to: output)
    }
    /// Which conversion a `normalized/` file holds. Bump it when `normalize` changes its output: older files
    /// are then never read again, are regenerated on first use, and the audio cache prunes them like any
    /// unused entry. 2 (DEV-48): the mastering sample-rate converter; before it, the unversioned default.
    static let normalizedVersion = 2
    /// The `normalized/` file name for a source: 64 hex characters (the cache inventory's shape) and `.wav`.
    func normalizedName(_ path: String) -> String { digest("normalized-v\(Self.normalizedVersion):" + path) + ".wav" }
    private let playableLock = NSLock()
    private var playable: [String:(size:Int,modified:Date,plain:Bool)] = [:]
    /// Whether a recording already is what `normalize` would write, one channel or two: 44.1 kHz 16-bit PCM. The
    /// mix reads it in place, sample for sample the same, so it needs no second copy. The answer is remembered by
    /// path, size and modification date.
    func plain(_ url: URL) -> Bool {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path) else { return false }
        let size = (attributes[.size] as? NSNumber)?.intValue ?? -1, modified = attributes[.modificationDate] as? Date ?? .distantPast
        playableLock.lock()
        if let known = playable[url.path], known.size == size, known.modified == modified { playableLock.unlock(); return known.plain }
        playableLock.unlock()
        var plain = false
        if url.pathExtension.lowercased() == "wav", let file = try? AVAudioFile(forReading: url) {
            let format = file.fileFormat, stream = format.streamDescription.pointee
            plain = stream.mFormatID == kAudioFormatLinearPCM && stream.mBitsPerChannel == 16 && stream.mFormatFlags & kAudioFormatFlagIsFloat == 0 &&
                format.sampleRate == Self.rate && (1...2).contains(format.channelCount) &&
                Double(file.length) >= 0.05 * Self.rate && Double(file.length) <= 7200 * Self.rate
        }
        playableLock.lock(); playable[url.path] = (size, modified, plain); playableLock.unlock()
        return plain
    }
    /// The file the mix reads for a recording: the recording itself when it is `plain`, else its converted copy.
    func mixSource(_ path: String, cancelled:()->Bool = { false }) throws -> URL {
        let original = try resolve(path)
        return plain(original) ? original : try normalized(path, cancelled:cancelled)
    }
    /// Converts every recording that needs it before a mix opens them, a few at a time: the first opening of a long
    /// episode converts each of its lines. A recording that fails is left for the mix to report in its own order.
    func prepare(_ paths: [String], cancelled:()->Bool = { false }) {
        var waiting: [String] = []
        for path in Set(paths) {
            if cancelled() { return }
            guard let original = try? resolve(path), !plain(original) else { continue }
            if !FileManager.default.fileExists(atPath: data.appendingPathComponent("normalized/" + normalizedName(path)).path) { waiting.append(path) }
        }
        if waiting.isEmpty { return }
        let lock = NSLock(), workers = min(waiting.count, max(1, min(4, ProcessInfo.processInfo.activeProcessorCount - 2)))
        withoutActuallyEscaping(cancelled) { cancelled in
            DispatchQueue.concurrentPerform(iterations: workers) { _ in
                while !cancelled() {
                    lock.lock(); let next = waiting.popLast(); lock.unlock()
                    guard let next else { return }
                    autoreleasepool { _ = try? normalized(next, cancelled: cancelled) }
                }
            }
        }
    }
    func normalized(_ path: String, cancelled:()->Bool = { false }) throws -> URL {
        // Live configuration and export run on independent worker queues. Publish
        // a complete cache file once; neither reader can see a partial conversion.
        normalizationRegistry.lock()
        let lock = normalizationLocks[path] ?? NSLock()
        normalizationLocks[path] = lock
        normalizationRegistry.unlock()
        while !lock.try() { if cancelled() { throw fail("Audio preparation cancelled.") }; Thread.sleep(forTimeInterval:0.01) }; defer { lock.unlock() }
        let url = try directory("normalized").appendingPathComponent(normalizedName(path))
        if !FileManager.default.fileExists(atPath: url.path) { try normalize(resolve(path), to: url, cancelled:cancelled) }
        return url
    }
    func inspect(_ url: URL) throws -> (Double, [Double]) {
        let file = try AVAudioFile(forReading: url)
        let duration = Double(file.length) / Self.rate
        let bucket = max(1, Int(ceil(Double(file.length) / 1200)))
        let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(bucket))!
        var peaks: [Double] = []
        while file.framePosition < file.length {
            try file.read(into: buffer, frameCount: AVAudioFrameCount(bucket))
            var peak: Float = 0
            for channel in 0..<2 { for i in 0..<Int(buffer.frameLength) { peak = max(peak, abs(buffer.floatChannelData![channel][i])) } }
            peaks.append(Double(peak))
        }
        return (duration, peaks)
    }
    // Playback and export share this bounded, sample-accurate mixing kernel. Its semantics are defined by
    // studio/mix-controls.ts (mixGain, duckGain, automationDb, softClip); service/render-mix.ts ports it too.
    final class Mix {
        /// Clip gain ceiling: +12 dB (10^(12/20)), with the same rounding slack as GAIN_LIMIT.
        static let maxGain = 3.9810717055349722 + 1e-6
        /// Master soft-clip guard threshold: -1 dBFS. Samples at or below it pass unchanged.
        static let softThreshold: Float = 0.8912509381337456
        /// Identity up to -1 dBFS, then a tanh knee that approaches but never reaches full scale.
        static func softClip(_ value: Float) -> Float {
            let magnitude = abs(value)
            if magnitude <= softThreshold { return value }
            let room = 1 - softThreshold, shaped = softThreshold + room * tanh((magnitude - softThreshold) / room)
            return value < 0 ? -shaped : shaped
        }
        struct Duck { let floor: Float; let attack: Int64; let release: Int64; let hold: Int64 }
        /// One gain automation point in frames: the level (dB) its ramp starts from, its target (dB and linear).
        struct Point { let at: Int64; let ramp: Int64; let gainDb: Double; let startDb: Double; let target: Float }
        /// A loop seam on the original clock, in frames: equal-power fade in from `from`, fade out ending at `to`.
        struct Splice { let from: Int64; let to: Int64; let fadeIn: Int64; let fadeOut: Int64 }
        struct Controls { let fadeIn: Int64; let fadeOut: Int64; let span: Int64; let offset: Int64; let duck: Duck?; let automation: [Point]; var curveIn = false; var curveOut = false; var splice: Splice? = nil }
        /// sin(x·π/2) for x clamped to 0–1: the equal-power fade (mix-controls equalPower).
        static func equalPower(_ x: Float) -> Float { sin(max(0,min(1,x))*Float.pi/2) }
        /// The duck's eased attack/release shape (mix-controls.ts `duckCurve`): a raised cosine, 0→1.
        static func duckCurve(_ x: Float) -> Float { (1-cos(max(0,min(1,x))*Float.pi))/2 }
        static let maxSplice = 10.0
        struct Clip {
            let id: String
            let url: URL
            let start: Int64
            let sourceStart: Int64
            let length: Int64
            var gain: Float
            var target: Float
            let controls: Controls?
        }
        /// R4a master (bus) gain limits, linear: -24 dB to +12 dB with rounding slack (mix-controls MASTER_GAIN_MIN/MAX).
        static let masterRange = (0.06309573444801933 - 1e-9)...(3.9810717055349722 + 1e-6)
        let frames: Int64
        let origin: Int64
        /// Linear master gain on the summed mix, before the soft-clip guard (1 when the plan has none).
        let master: Float
        let speech: [(start:Int64,end:Int64,open:Bool)]
        let duration: Double
        var clips: [Clip]
        let buffer: AVAudioPCMBuffer
        let input: AVAudioPCMBuffer
        /// A one-channel recording's samples, which both sides of the mix read.
        let mono: AVAudioPCMBuffer
        var peak: Float = 0
        var clipped = 0
        var limited = 0
        private var files: [URL: AVAudioFile] = [:]
        private var recent: [URL] = []
        var openFileCount: Int { files.count }
        private func audioFile(_ url:URL) throws -> AVAudioFile {
            if let cached = files[url] { recent.removeAll { $0 == url }; recent.append(url); return cached }
            if recent.count >= 32 { files.removeValue(forKey:recent.removeFirst()) }
            let file = try AVAudioFile(forReading:url); files[url] = file; recent.append(url); return file
        }
        /// `reusing`: the arrangement this one replaces on the same queue; recordings both use
        /// keep their open files, so the first blocks after a take switch do not reopen them.
        init(engine: StudioAudioEngine, spec: [String: Any], reusing previous: Mix? = nil, cancelled:()->Bool = { false }) throws {
            guard let duration = spec["duration"] as? Double, duration.isFinite, duration > 0, duration <= 7200,
                  let entries = spec["clips"] as? [[String: Any]], entries.count <= 2000 else { throw engine.fail("Invalid session length or clip count.") }
            let originSeconds = spec["origin"] as? Double ?? 0
            guard originSeconds.isFinite, originSeconds>=0, originSeconds+duration<=7200+2/StudioAudioEngine.rate else { throw engine.fail("Invalid mix clock.") }
            origin = Int64((originSeconds*StudioAudioEngine.rate).rounded())
            if let value = spec["master"] { guard let gain = value as? Double, gain.isFinite, Mix.masterRange.contains(gain) else { throw engine.fail("Invalid master gain.") }; master = Float(gain) } else { master = 1 }
            let regions = spec["speech"] as? [[String:Any]] ?? []
            guard regions.count<=2000 else { throw engine.fail("Too many voice regions.") }
            var intervals: [(start:Int64,end:Int64,open:Bool)] = []
            for region in regions {
                guard let start=region["start"] as? Double, let end=region["end"] as? Double, start.isFinite, end.isFinite, start>=0, end>start, end<=7200+2/StudioAudioEngine.rate else { throw engine.fail("Invalid scheduled voice region.") }
                // open: the gap after this region is a scene break, where the duck releases whatever its hold.
                let open: Bool
                if let flag=region["open"] { guard let value=flag as? Bool else { throw engine.fail("Invalid scheduled voice region.") }; open=value } else { open=false }
                intervals.append((Int64((start*StudioAudioEngine.rate).rounded()),Int64((end*StudioAudioEngine.rate).rounded()),open))
            }
            intervals.sort { $0.start < $1.start }; var merged: [(start:Int64,end:Int64,open:Bool)] = []
            // A merged region takes the scene break of whichever part ends last (render-mix.ts does the same).
            for interval in intervals { if let last=merged.last, interval.start<=last.end+1 { if interval.end>=last.end { merged[merged.count-1].open=interval.open }; merged[merged.count-1].end=max(last.end,interval.end) } else { merged.append(interval) } }
            speech=merged
            self.duration = duration; frames = Int64((duration * StudioAudioEngine.rate).rounded())
            buffer = AVAudioPCMBuffer(pcmFormat:engine.format,frameCapacity:4096)!
            input = AVAudioPCMBuffer(pcmFormat:engine.format,frameCapacity:4096)!
            mono = AVAudioPCMBuffer(pcmFormat:AVAudioFormat(standardFormatWithSampleRate:StudioAudioEngine.rate,channels:1)!,frameCapacity:4096)!
            engine.prepare(entries.compactMap { $0["src"] as? String },cancelled:cancelled)
            var metadata: [String: (URL,Int64)] = [:], prepared: [Clip] = [], ids = Set<String>()
            for (index,entry) in entries.enumerated() {
                if cancelled() { throw engine.fail("Audio preparation cancelled.") }
                guard let src = entry["src"] as? String, let start = entry["start"] as? Double,
                      let sourceStart = entry["sourceStart"] as? Double, let sourceEnd = entry["sourceEnd"] as? Double,
                      let gain = entry["gain"] as? Double, [start,sourceStart,sourceEnd,gain].allSatisfy({ $0.isFinite }),
                      start >= 0, sourceStart >= 0, sourceEnd > sourceStart, gain >= 0, gain <= Mix.maxGain else { throw engine.fail("Invalid clip timing or volume.") }
                let id = entry["id"] as? String ?? String(index)
                guard ids.insert(id).inserted else { throw engine.fail("Clip identities must be unique.") }
                let info: (URL,Int64)
                if let cached = metadata[src] { info = cached }
                else { let url = try engine.mixSource(src,cancelled:cancelled); info = (url,try engine.frameLength(url)); metadata[src] = info }
                let first = Int64((sourceStart * StudioAudioEngine.rate).rounded()), length = Int64(((sourceEnd-sourceStart) * StudioAudioEngine.rate).rounded())
                guard first + length <= info.1 + 2 else { throw engine.fail("A clip extends beyond its source recording.") }
                var controls: Controls?
                if let value=entry["mix"] as? [String:Any] {
                    guard let fadeIn=value["fadeIn"] as? Double, let fadeOut=value["fadeOut"] as? Double, let span=value["span"] as? Double, let offset=value["offset"] as? Double, [fadeIn,fadeOut,span,offset].allSatisfy({$0.isFinite}), fadeIn>=0, fadeOut>=0, span>0, span<=7200, fadeIn<=min(30,span), fadeOut<=min(30,span), offset>=0, offset+(sourceEnd-sourceStart)<=span+2/StudioAudioEngine.rate else { throw engine.fail("Invalid clip fades.") }
                    var duck: Duck?
                    if let v=value["duck"] as? [String:Any] { let hold=v["hold"] as? Double ?? 0; guard spec["speech"] != nil, let floor=v["floor"] as? Double, let attack=v["attack"] as? Double, let release=v["release"] as? Double, [floor,attack,release,hold].allSatisfy({$0.isFinite}), floor>=0, floor<=1, attack>=0, attack<=5, release>=0, release<=10, hold>=0, hold<=30 else { throw engine.fail("Invalid music ducking or missing voice regions.") };duck=Duck(floor:Float(floor),attack:Int64((attack*StudioAudioEngine.rate).rounded()),release:Int64((release*StudioAudioEngine.rate).rounded()),hold:Int64((hold*StudioAudioEngine.rate).rounded())) }
                    var automation: [Point] = []
                    if let list=value["automation"] {
                        guard let points=list as? [[String:Any]], points.count<=256 else { throw engine.fail("Invalid clip automation.") }
                        var previous: (at:Double,ramp:Double,gainDb:Double,startDb:Double)?
                        for point in points {
                            guard let at=point["at"] as? Double, let gainDb=point["gainDb"] as? Double, let ramp=point["ramp"] as? Double, [at,gainDb,ramp].allSatisfy({$0.isFinite}), at>=0, at<=7200, gainDb >= -60, gainDb<=12, ramp>=0, ramp<=60, at>=(previous?.at ?? 0) else { throw engine.fail("Invalid clip automation.") }
                            // The level this ramp starts from: where the previous point's ramp had reached (mix-controls automationStarts).
                            let startDb: Double
                            if let p=previous { startDb = p.ramp>0 && at<p.at+p.ramp ? p.startDb+(p.gainDb-p.startDb)*(at-p.at)/p.ramp : p.gainDb } else { startDb = 0 }
                            automation.append(Point(at:Int64((at*StudioAudioEngine.rate).rounded()),ramp:Int64((ramp*StudioAudioEngine.rate).rounded()),gainDb:gainDb,startDb:startDb,target:Float(pow(10,gainDb/20))))
                            previous=(at,ramp,gainDb,startDb)
                        }
                    }
                    controls=Controls(fadeIn:Int64((fadeIn*StudioAudioEngine.rate).rounded()),fadeOut:Int64((fadeOut*StudioAudioEngine.rate).rounded()),span:Int64((span*StudioAudioEngine.rate).rounded()),offset:Int64((offset*StudioAudioEngine.rate).rounded()),duck:duck,automation:automation)
                    for (key,flag) in [("curveIn",0),("curveOut",1)] {
                        guard let curve=value[key] else { continue }
                        guard curve as? String == "equal-power" else { throw engine.fail("Invalid clip fade curve.") }
                        if flag==0 { controls!.curveIn=true } else { controls!.curveOut=true }
                    }
                    if let v=value["splice"] {
                        guard let seam=v as? [String:Any], let from=seam["from"] as? Double, let to=seam["to"] as? Double, let fadeIn=seam["in"] as? Double, let fadeOut=seam["out"] as? Double, [from,to,fadeIn,fadeOut].allSatisfy({$0.isFinite}), from>=0, to<=7200, from<to, fadeIn>=0, fadeOut>=0, fadeIn<=Mix.maxSplice, fadeOut<=Mix.maxSplice, fadeIn+fadeOut<=to-from+1e-6 else { throw engine.fail("Invalid loop seam.") }
                        let frames={(seconds:Double) in Int64((seconds*StudioAudioEngine.rate).rounded())}
                        controls!.splice=Splice(from:frames(from),to:frames(to),fadeIn:frames(fadeIn),fadeOut:frames(fadeOut))
                    }
                } else if entry["mix"] != nil { throw engine.fail("Invalid clip mix controls.") }
                prepared.append(Clip(id:id,url:info.0,start:Int64((start * StudioAudioEngine.rate).rounded()),sourceStart:first,length:length,gain:Float(gain),target:Float(gain),controls:controls))
            }
            clips = prepared
            if let previous {
                let used = Set(prepared.map(\.url))
                for url in previous.recent where used.contains(url) && recent.count < 32 { if let file = previous.files[url] { files[url] = file; recent.append(url) } }
            }
        }
        func gains(_ entries: [[String: Any]], engine: StudioAudioEngine) throws {
            guard entries.count == clips.count else { throw engine.fail("The audio arrangement changed. Prepare it again.") }
            let values = try entries.map { entry -> (String,Float) in
                guard let id = entry["id"] as? String, let gain = entry["gain"] as? Double, gain.isFinite, gain >= 0, gain <= Mix.maxGain else { throw engine.fail("Invalid live volume.") }
                return (id,Float(gain))
            }
            guard zip(values,clips).allSatisfy({ $0.0.0 == $0.1.id }) else { throw engine.fail("The audio arrangement changed. Prepare it again.") }
            for i in clips.indices { clips[i].target = values[i].1 }
        }
        func gain(_ id:String, _ value:Double, engine: StudioAudioEngine) throws {
            guard value.isFinite, value >= 0, value <= Mix.maxGain, let index = clips.firstIndex(where:{$0.id == id}) else { throw engine.fail("Select a valid clip volume.") }
            clips[index].target = Float(value)
        }
        @discardableResult func fill(at:Int64, count:Int, smoothing:Bool = false) throws -> AVAudioPCMBuffer {
            let count = max(0,min(4096,count)); buffer.frameLength = AVAudioFrameCount(count)
            for channel in 0..<2 { buffer.floatChannelData![channel].update(repeating:0,count:count) }
            for index in clips.indices {
                let clip = clips[index]
                let first = max(at,clip.start), end = min(at+Int64(count),clip.start+clip.length)
                if end > first && (clip.gain > 0 || clip.target > 0) {
                    let file = try audioFile(clip.url)
                    file.framePosition = min(file.length,clip.sourceStart+first-clip.start)
                    let input = file.processingFormat.channelCount == 1 ? mono : self.input
                    try file.read(into:input,frameCount:AVAudioFrameCount(end-first))
                    var low=0,high=speech.count
                    while low<high { let middle=(low+high)/2;if speech[middle].start<=origin+first { low=middle+1 } else { high=middle } };var voice=low-1
                    let left=buffer.floatChannelData![0],right=buffer.floatChannelData![1],sourceLeft=input.floatChannelData![0],sourceRight=input.floatChannelData![Int(input.format.channelCount)-1]
                    // Automation cursor: the points that have started by the clip's first original frame.
                    let points=clip.controls?.automation ?? []
                    var point=0
                    if let control=clip.controls { while point<points.count && points[point].at<=control.offset+first-clip.start { point+=1 } }
                    for i in 0..<Int(input.frameLength) {
                        let offset=first-clip.start+Int64(i),world=origin+first+Int64(i)
                        let edge=max(0,min(1,min(Float(offset)/132,Float(clip.length-1-offset)/132)))
                        let progress=smoothing ? min(1,Float(first-at+Int64(i)+1)/256) : 1
                        let gain=clip.gain+(clip.target-clip.gain)*progress
                        var effect: Float=1, envelope: Float=1
                        if let control=clip.controls {
                            let original=control.offset+offset
                            if control.fadeIn>0 { let x=max(0,Float(original)/Float(control.fadeIn));effect=min(effect,control.curveIn ? Mix.equalPower(x) : x) }
                            if control.fadeOut>0 { let x=max(0,Float(control.span-1-original)/Float(control.fadeOut));effect=min(effect,control.curveOut ? Mix.equalPower(x) : x) }
                            // Loop seam: equal-power splice gains multiply the fades, duck and automation.
                            if let seam=control.splice {
                                if seam.fadeIn>0 && original<seam.from+seam.fadeIn { envelope*=Mix.equalPower(Float(original-seam.from)/Float(seam.fadeIn)) }
                                if seam.fadeOut>0 && original>seam.to-seam.fadeOut { envelope*=Mix.equalPower(Float(seam.to-original)/Float(seam.fadeOut)) }
                            }
                            if let duck=control.duck {
                                while voice+1<speech.count && speech[voice+1].start<=world { voice+=1 }
                                // Phrase hold: a gap shorter than hold before the next voice region stays at the floor.
                                if voice>=0 { let last=speech[voice];if world<=last.end { effect=min(effect,duck.floor) } else if duck.hold>0 && !last.open && voice+1<speech.count && speech[voice+1].start-last.end<duck.hold { effect=min(effect,duck.floor) } else if duck.release>0 && world<last.end+duck.release { effect=min(effect,duck.floor+(1-duck.floor)*Mix.duckCurve(Float(world-last.end)/Float(duck.release))) } }
                                if voice+1<speech.count && duck.attack>0 { let next=speech[voice+1];if world>next.start-duck.attack { effect=min(effect,1-(1-duck.floor)*Mix.duckCurve(Float(world-(next.start-duck.attack))/Float(duck.attack))) } }
                            }
                        }
                        if !points.isEmpty, let control=clip.controls {
                            let original=control.offset+offset
                            while point<points.count && points[point].at<=original { point+=1 }
                            if point>0 { let p=points[point-1];envelope *= p.ramp>0 && original<p.at+p.ramp ? Float(pow(10,(p.startDb+(p.gainDb-p.startDb)*Double(original-p.at)/Double(p.ramp))/20)) : p.target }
                        }
                        let destination=Int(first-at)+i
                        left[destination]+=sourceLeft[i]*gain*edge*effect*envelope;right[destination]+=sourceRight[i]*gain*edge*effect*envelope
                    }
                }
                let progress = smoothing ? min(1,Float(count)/256) : 1
                clips[index].gain += (clip.target-clips[index].gain)*progress
            }
            // Master gain, then the soft-clip guard: peak and clipped describe the sum before the guard; limited counts reshaped samples.
            for channel in 0..<2 { for i in 0..<count {
                let value = master == 1 ? buffer.floatChannelData![channel][i] : buffer.floatChannelData![channel][i]*master; peak = max(peak,abs(value))
                if abs(value) > 1 { clipped += 1 }
                let guarded = Mix.softClip(value)
                if guarded != value { limited += 1 }
                buffer.floatChannelData![channel][i] = max(-1,min(1,guarded))
            } }
            return buffer
        }
    }
    /// Bumped when the kernel renders the same spec differently, so cached mixes are not reused. 2: hold, automation, soft clip.
    /// 3: equal-power fade curves and loop-seam splices. 4: eased duck attack/release, no hold across a scene break.
    /// 5 (DEV-48): sources are normalized with the mastering sample-rate converter (`normalizedVersion` 2).
    static let kernelVersion = 5
    func mixKey(_ spec: [String: Any]) throws -> String {
        let encoded = try JSONSerialization.data(withJSONObject: spec, options: [.sortedKeys])
        return digest("kernel-\(Self.kernelVersion):" + String(decoding: encoded, as: UTF8.self))
    }
    func render(_ spec: [String: Any],progress:(Double)->Void = { _ in }) throws -> [String: Any] {
        let key = try mixKey(spec)
        let directory = try directory("mixes")
        let output = directory.appendingPathComponent(key + ".wav")
        let report = directory.appendingPathComponent(key + ".json")
        if FileManager.default.fileExists(atPath: output.path), let bytes = try? Data(contentsOf: report), let saved = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any] { return saved }
        let mix = try Mix(engine:self,spec:spec), frames = mix.frames, duration = mix.duration
        // An interrupted report write must not poison the next render attempt.
        if FileManager.default.fileExists(atPath:output.path) { try FileManager.default.removeItem(at:output) }
        let temporary = directory.appendingPathComponent(key + ".partial.wav")
        defer { try? FileManager.default.removeItem(at: temporary) }
        do {
            let target = try AVAudioFile(forWriting: temporary, settings: [AVFormatIDKey:kAudioFormatLinearPCM, AVSampleRateKey:Self.rate, AVNumberOfChannelsKey:2, AVLinearPCMBitDepthKey:16, AVLinearPCMIsFloatKey:false, AVLinearPCMIsBigEndianKey:false])
            var at: Int64 = 0,lastProgress = -1
            progress(0)
            while at < frames {
                let count = Int(min(4096,frames-at))
                try target.write(from:mix.fill(at:at,count:count)); at += Int64(count)
                let percent=Int(Double(at)/Double(frames)*100);if percent != lastProgress { progress(Double(at)/Double(frames));lastProgress=percent }
            }
        }
        if FileManager.default.fileExists(atPath:output.path) { _ = try FileManager.default.replaceItemAt(output,withItemAt:temporary) }
        else { try FileManager.default.moveItem(at:temporary,to:output) }
        let result: [String: Any] = ["ok":true,"error":"","src":"app:/data/mixes/"+key+".wav","frames":frames,"duration":duration,"peak":Double(mix.peak),"clipped":mix.clipped,"limited":mix.limited]
        try JSONSerialization.data(withJSONObject: result).write(to: report, options: .atomic)
        return result
    }
    func mp3(_ source: URL, to output: URL,progress:(Double)->Void = { _ in }) throws {
        guard let js = JSContext() else { throw fail("The MP3 encoder could not start.") }
        var jsError: String?
        js.exceptionHandler = { _,error in jsError = error?.toString() }
        js.evaluateScript(try String(contentsOf: assets.appendingPathComponent("lame.min.js"), encoding:.utf8))
        js.evaluateScript("var encoder = new lamejs.Mp3Encoder(2,44100,320); function encode(left,right){return Array.from(encoder.encodeBuffer(Int16Array.from(left),Int16Array.from(right)));} function finish(){return Array.from(encoder.flush());}")
        if let error = jsError { throw fail("MP3 encoder: " + error) }
        let file = try AVAudioFile(forReading: source)
        let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity:1152)!
        FileManager.default.createFile(atPath: output.path, contents: nil)
        let target = try FileHandle(forWritingTo: output); defer { try? target.close() }
        var lastProgress = -1
        progress(0)
        // A pool for each block: an hour of audio is 140,000 of them, each with thousands of boxed samples.
        while file.framePosition < file.length { try autoreleasepool {
            try file.read(into:buffer,frameCount:1152)
            let channels = (0..<2).map { c in (0..<Int(buffer.frameLength)).map { i in Int(max(-32768,min(32767,buffer.floatChannelData![c][i]*32767))) } }
            let result = js.objectForKeyedSubscript("encode")?.call(withArguments:channels)
            if let error = jsError { throw fail("MP3 encoding failed: " + error) }
            guard let bytes = result?.toArray() as? [NSNumber] else { throw fail("MP3 encoding returned no data.") }
            try target.write(contentsOf:Data(bytes.map { UInt8(truncatingIfNeeded:$0.intValue) }))
            let fraction=Double(file.framePosition)/Double(file.length),percent=Int(fraction*100);if percent != lastProgress { progress(fraction);lastProgress=percent }
        } }
        let result = js.objectForKeyedSubscript("finish")?.call(withArguments:[])
        if let error = jsError { throw fail("MP3 encoding failed: " + error) }
        guard let bytes = result?.toArray() as? [NSNumber] else { throw fail("MP3 encoding did not finish.") }
        try target.write(contentsOf:Data(bytes.map { UInt8(truncatingIfNeeded:$0.intValue) }))
    }
    func export(_ path: String, format: String, expected: [String:Any]? = nil, credits: String = "",progress:(Double)->Void = { _ in }) throws -> [String: Any] {
        if let expected { guard path == "app:/data/mixes/" + (try mixKey(expected)) + ".wav" else { throw fail("The rendered audio belongs to a different mix. Render the current mix again.") } }
        guard credits.utf8.count <= 2_000_000 else { throw fail("The attribution list is too large to export.") }
        guard ["wav","mp3"].contains(format), path.hasPrefix("app:/data/mixes/") else { throw fail("Render the current mix before exporting.") }
        let source = try resolve(path), directory = try directory("exports")
        let name = "episode-" + String(UUID().uuidString.prefix(8)) + "." + format
        let output = directory.appendingPathComponent(name)
        do {
            progress(0)
            if format == "wav" { try FileManager.default.copyItem(at:source,to:output) }
            else { try mp3(source,to:output,progress:progress) }
            progress(1)
        } catch { try? FileManager.default.removeItem(at:output); throw error }
        let creditName = name + ".attribution.txt"
        do { if !credits.isEmpty { try credits.write(to:directory.appendingPathComponent(creditName),atomically:true,encoding:.utf8) } } catch { try? FileManager.default.removeItem(at:output); throw error }
        let bytes = (try FileManager.default.attributesOfItem(atPath:output.path)[.size] as? NSNumber)?.int64Value ?? 0
        return ["ok":true,"error":"","src":"app:/data/exports/"+name,"name":name,"bytes":bytes,"creditSrc":credits.isEmpty ? "" : "app:/data/exports/"+creditName]
    }
}
