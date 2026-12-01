import Foundation
import AVFoundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

final class StudioAudio: ExactModule {
    private let worker = DispatchQueue(label:"gg.j1philli.audio.render",qos:.userInitiated)
    private let initialization = NSRecursiveLock()
    private let syncWorker = DispatchQueue(label:"gg.j1philli.audio.sync",qos:.utility)
    private var storedSync: StudioSyncAudio?
    private var syncAudio: StudioSyncAudio {
        initialization.lock(); defer { initialization.unlock() }
        if let storedSync { return storedSync }; let value = StudioSyncAudio(engine:engine); storedSync = value; return value
    }
    private var storedEngine: StudioAudioEngine?
    private var storedLive: StudioLiveAudio?
    private var engine: StudioAudioEngine {
        initialization.lock(); defer { initialization.unlock() }
        if let storedEngine { return storedEngine }
        let value = StudioAudioEngine(data:context.data,assets:Bundle.main.resourceURL!.appendingPathComponent("assets"))
        storedEngine = value; return value
    }
    private var live: StudioLiveAudio {
        initialization.lock(); defer { initialization.unlock() }
        if let storedLive { return storedLive }
        let value = StudioLiveAudio(storage:engine); storedLive = value
        value.observe = { [weak self] snapshot in DispatchQueue.main.async { self?.nowPlaying.observe(snapshot) } }
        return value
    }
    // Now Playing and the system's media commands (main thread). `media` is
    // what the app reads back through `native.watch(Self.mediaTopic)`: each
    // command the system delivered, already applied to the player, as the
    // state it left (paused or not, the last seek's target), numbered within
    // this module's `session` so a kept answer from an earlier launch is
    // recognised and never replayed.
    static let mediaTopic = "studio.media"
    private lazy var nowPlaying: StudioNowPlaying = {
        let value = StudioNowPlaying(publish:!context.agent) { [weak self] name,interval in self?.remote(name,value:interval) }
        value.changed = { [weak self] in
            guard let self else { return }
            self.context.changed(Self.mediaTopic)
            if self.nowPlaying.readback["published"] as? Bool == true { self.runScript() }
        }
        return value
    }()
    private let mediaSession = UUID().uuidString
    private var media: [String:Any] = ["seq":0,"source":"","paused":true,"seekSeq":0,"seekAt":0.0]
    private var foreground: (source:String,at:Double,playing:Bool,wall:Date)?
    private var observers: [NSObjectProtocol] = []
    private var scripted = false
    private func remote(_ name:String,value:Double?) {
        let live = self.live
        live.queue.async { [weak self] in
            guard let applied = live.remote(name,value:value) else { return }
            DispatchQueue.main.async {
                guard let self else { return }
                let seq = (self.media["seq"] as? Int ?? 0) + 1
                var next = self.media
                next["seq"] = seq; next["source"] = applied.snapshot["source"] as? String ?? ""
                next["paused"] = !(applied.snapshot["playing"] as? Bool ?? false)
                if let target = applied.intent.seek { next["seekSeq"] = seq; next["seekAt"] = target }
                self.media = next
                self.nowPlaying.observe(applied.snapshot,force:true)
                self.context.changed(Self.mediaTopic)
            }
        }
    }
    /// Where the player was as the app came forward: the nearest moment to a
    /// tap on the Live Activity's Fix that this process can know.
    private func watchForeground() {
        guard observers.isEmpty else { return }
        #if os(iOS)
        observers.append(NotificationCenter.default.addObserver(forName:UIApplication.willEnterForegroundNotification,object:nil,queue:.main) { [weak self] _ in
            guard let self, let live = self.storedLive else { return }
            live.queue.async { let moment = live.moment(); guard moment.heard else { return }
                DispatchQueue.main.async { self.foreground = (moment.source,moment.at,moment.playing,Date()) } }
        })
        #endif
    }
    /// Under the agent only: `STUDIO_REMOTE_SCRIPT="1000:skipBackward,2500:pause"`
    /// delivers those media commands that many session milliseconds after the
    /// episode first plays, through the same path as the system's targets.
    private func runScript() {
        guard context.agent, !scripted, let script = ProcessInfo.processInfo.environment["STUDIO_REMOTE_SCRIPT"], !script.isEmpty else { return }
        scripted = true
        for step in script.split(separator:",") {
            let parts = step.split(separator:":").map(String.init)
            guard parts.count >= 2, let ms = Double(parts[0]) else { continue }
            let value = parts.count > 2 ? Double(parts[2]) : nil
            context.after(ms,coalescing:true) { [weak self] in self?.remote(parts[1],value:value) }
        }
    }
    override func call(_ request:[String:Any]) throws -> [String:Any] {
        guard request["op"] as? String == "media" else { throw ExactNativeRefusal("Unknown audio query.") }
        return media.merging(nowPlaying.readback) { _,new in new }.merging(["session":mediaSession]) { _,new in new }
    }
    // Batch downloads in flight (Downloads.swift), cancelled when the module is torn down.
    private let downloadsLock = NSLock()
    private var downloads: [ObjectIdentifier:StudioDownloads] = [:]
    override func destroy() {
        downloadsLock.lock(); let active = Array(downloads.values); downloads = [:]; downloadsLock.unlock()
        for download in active { download.cancel() }
        nowPlaying.destroy()
        for token in observers { NotificationCenter.default.removeObserver(token) }
        observers = []
    }
    private let mediaWorker = DispatchQueue(label:"audio.media-checks",qos:.userInitiated)
    private let qualityLock = NSLock()
    private var qualityCancelled = Set<String>()
    private var qualityRequests = Set<String>()
    private var qualityProgress = [String:Double]()
    override func later(_ request:[String:Any],reply:ExactReply) {
        if request["op"] as? String == "cacheClock" { reply.send(["ok":true,"now":Date().timeIntervalSince1970*1000]);return }
        if request["op"] as? String == "qualityProgress" {
            let id=request["request"] as? String ?? ""
            qualityLock.lock();let active=qualityProgress[id] != nil,fraction=qualityProgress[id] ?? 0;qualityLock.unlock()
            reply.send(["active":active,"fraction":fraction]);return
        }
        if request["op"] as? String == "qualityCancel" {
            let id = request["request"] as? String ?? ""
            qualityLock.lock(); if qualityRequests.contains(id) { qualityCancelled.insert(id) }; qualityLock.unlock()
            reply.send(["ok":true,"error":""]); return
        }
        if request["op"] as? String == "mediaStatus" {
            mediaWorker.async { [self] in do { guard let paths=request["paths"] as? [String] else { throw engine.fail("Choose recording paths to check.") };reply.send(try StudioAudioCache(engine:engine).mediaStatus(paths)) } catch { reply.fail(error.localizedDescription) } };return
        }
        if request["op"] as? String == "live" { watchForeground(); live.request(request) { reply.send($0) }; return }
        if request["op"] as? String == "nowPlaying" {
            let text = { (key:String) in request[key] as? String ?? "" }
            nowPlaying.describe(.init(source:text("source"),title:text("title"),artist:text("artist"),kind:text("kind"),episode:text("episode")))
            reply.send(["ok":true,"error":""]); return
        }
        if request["op"] as? String == "moment" {
            let source = request["source"] as? String ?? ""
            if let foreground, foreground.source == source, Date().timeIntervalSince(foreground.wall) < 15 {
                self.foreground = nil
                reply.send(["ok":true,"error":"","source":source,"at":foreground.at,"playing":foreground.playing]); return
            }
            let live = self.live
            live.queue.async { let moment = live.moment()
                reply.send(["ok":moment.heard && moment.source == source && !source.isEmpty,"error":"","source":moment.source,"at":moment.at,"playing":moment.playing]) }
            return
        }
        if request["op"] as? String == "deliver" { deliver(request,reply:reply); return }
        if request["op"] as? String == "downloadFiles" {
            let download = StudioDownloads(engine:engine), id = ObjectIdentifier(download)
            downloadsLock.lock(); downloads[id] = download; downloadsLock.unlock()
            download.start(request,reply:{ [weak self] result in
                self?.downloadsLock.lock(); self?.downloads.removeValue(forKey:id); self?.downloadsLock.unlock()
                switch result { case .success(let value): reply.send(value); case .failure(let error): reply.fail(error.localizedDescription) }
            }) { [weak self] path in self?.context.wrote(path) }; return
        }
        if let operation = request["op"] as? String, operation.hasPrefix("sync") {
            syncWorker.async { [self] in do { let result = try syncAudio.request(request); context.wrote("app:/data/sync-transfers"); if let src = result["src"] as? String, operation == "syncAssemble" { context.wrote(src) }; reply.send(result) } catch { reply.fail(error.localizedDescription) } }; return
        }
        if request["op"] as? String == "quality" {
            guard let id = request["request"] as? String, !id.isEmpty, id.count<=300 else { reply.fail("Invalid audio check identity."); return }
            qualityLock.lock(); let added = qualityRequests.insert(id).inserted; if added { qualityProgress[id]=0 }; qualityLock.unlock()
            if !added { reply.fail("This audio check is already running."); return }
        }
        if ["render","export"].contains(request["op"] as? String ?? ""),let id=request["request"] as? String,id.count<=300 {
            qualityLock.lock();qualityProgress[id]=0;qualityLock.unlock()
        }
        worker.async { [self] in
            defer { if request["op"] as? String == "quality", let id = request["request"] as? String { qualityLock.lock(); qualityCancelled.remove(id); qualityRequests.remove(id); qualityProgress.removeValue(forKey:id); qualityLock.unlock() } }
            defer { if ["render","export"].contains(request["op"] as? String ?? ""),let id=request["request"] as? String { qualityLock.lock();qualityProgress.removeValue(forKey:id);qualityLock.unlock() } }
            let progress:(Double)->Void = { [self] fraction in if let id=request["request"] as? String { self.qualityLock.lock();self.qualityProgress[id]=fraction;self.qualityLock.unlock() } }
            do {
                switch request["op"] as? String {
                case "quality":
                    guard let spec = request["spec"] as? [String:Any], let id = request["request"] as? String, !id.isEmpty else { throw engine.fail("No mix to check.") }
                    var result = try StudioAudioQuality(engine:engine).measure(spec,silenceDBFS:request["silenceDBFS"] as? Double ?? -45,minimumSilence:request["minimumSilence"] as? Double ?? 1.2,cancelled:{ [self] in self.qualityLock.lock(); defer { self.qualityLock.unlock() }; return self.qualityCancelled.contains(id) },progress:{ [self] fraction in self.qualityLock.lock();self.qualityProgress[id]=fraction;self.qualityLock.unlock() })
                    if let canonical=request["canonicalPlan"] as? String {
                        guard canonical.utf8.count<=2_000_000,let data=canonical.data(using:.utf8),let decoded=try JSONSerialization.jsonObject(with:data) as? [String:Any],NSDictionary(dictionary:decoded).isEqual(to:spec) else { throw engine.fail("The checked audio plan does not match its requested identity.") }
                        result["specHash"]=engine.digest(canonical)
                    }
                    reply.send(result)
                case "render":
                    guard let spec = request["spec"] as? [String:Any] else { throw engine.fail("No session to render.") }
                    reply.send(try engine.render(spec,progress:progress))
                case "verifyDownload":
                    guard let path = request["path"] as? String, path.hasPrefix("app:/data/download-"), path.hasSuffix(".part.wav"),
                          let expected = request["duration"] as? Double, expected.isFinite, expected > 0, expected <= 7200 else { throw engine.fail("Invalid downloaded recording.") }
                    let file = try AVAudioFile(forReading: engine.resolve(path)), format = file.fileFormat
                    let duration = Double(file.length) / format.sampleRate
                    guard format.sampleRate == 24000, format.channelCount == 1,
                          format.streamDescription.pointee.mFormatID == kAudioFormatLinearPCM,
                          format.streamDescription.pointee.mBitsPerChannel == 16,
                          duration.isFinite, duration > 0, duration <= 7200, abs(duration - expected) <= 0.05,
                          let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 4096) else { throw engine.fail("The downloaded audio does not match its duration or format.") }
                    try file.read(into: buffer, frameCount: AVAudioFrameCount(min(file.length, 4096)))
                    file.framePosition = max(0, file.length - 4096)
                    let remaining = AVAudioFrameCount(file.length - file.framePosition)
                    try file.read(into: buffer, frameCount: remaining)
                    guard buffer.frameLength == remaining else { throw engine.fail("The downloaded recording is incomplete.") }
                    reply.send(["ok":true,"duration":duration])
                case "newId":
                    reply.send(["ok":true,"id":UUID().uuidString])
                case "import":
                    guard let path = request["path"] as? String, path.hasPrefix("app:/tmp/picked/"), !path.contains("..") else { throw engine.fail("Select an audio recording.") }
                    let source = context.temporary.appendingPathComponent(String(path.dropFirst(9)))
                    if let limit = request["maxSeconds"] as? Double {
                        let file = try AVAudioFile(forReading: source)
                        let seconds = Double(file.length) / file.fileFormat.sampleRate
                        guard seconds.isFinite, seconds > 0, seconds <= limit, limit <= 120 else { throw engine.fail("Select a reference recording of at most two minutes.") }
                    }
                    let id = UUID().uuidString
                    let output = try engine.directory("recordings").appendingPathComponent(id+".wav")
                    try engine.normalize(source,to:output)
                    let (duration,peaks) = try engine.inspect(output)
                    context.wrote("app:/data/recordings")
                    reply.send(["id":id,"src":"app:/data/recordings/"+id+".wav","duration":duration,"peaks":peaks])
                case "exportCacheInspect", "exportCachePrune":
                    reply.send(try StudioAudioCache(engine:engine).exports(request,prune:request["op"] as? String == "exportCachePrune"))
                    if request["op"] as? String == "exportCachePrune" { context.wrote("app:/data/exports") }
                case "cacheInspect", "cachePrune":
                    reply.send(try StudioAudioCache(engine:engine).inspect(request,prune:request["op"] as? String == "cachePrune"))
                    if request["op"] as? String == "cachePrune" { context.wrote("app:/data/mixes");context.wrote("app:/data/normalized") }
                case "export":
                    guard let spec = request["spec"] as? [String:Any] else { throw engine.fail("Choose the current mix to export.") }
                    reply.send(try engine.export(request["src"] as? String ?? "",format:request["format"] as? String ?? "",expected:spec,credits:request["credits"] as? String ?? "",progress:progress))
                    context.wrote("app:/data/exports")
                default: throw engine.fail("Unknown audio command.")
                }
            } catch { reply.fail(error.localizedDescription) }
        }
    }
    private func deliver(_ request:[String:Any],reply:ExactReply) {
        do {
            let path = request["src"] as? String ?? ""
            guard path.hasPrefix("app:/data/exports/") else { throw engine.fail("Export the mix first.") }
            let url = try engine.resolve(path)
            guard FileManager.default.fileExists(atPath:url.path) else { throw engine.fail("This export is unavailable. Create it again.") }
            let creditPath = request["creditSrc"] as? String ?? ""
            var creditURL:URL? = nil
            if !creditPath.isEmpty {
                guard creditPath == path + ".attribution.txt" else { throw engine.fail("This attribution file belongs to another export.") }
                let candidate = try engine.resolve(creditPath)
                guard FileManager.default.fileExists(atPath:candidate.path) else { throw engine.fail("The source credits are missing. Export this mix again.") }
                creditURL = candidate
            }
            if context.agent { reply.send(["ok":true,"error":""]); return }
            #if os(macOS)
            let panel = NSSavePanel(); panel.nameFieldStringValue = url.lastPathComponent
            panel.begin { response in
                guard response == .OK, let destination = panel.url else { reply.send(["ok":false,"error":"Save cancelled. The export remains in this app."]); return }
                do {
                    // NSSavePanel has already obtained overwrite consent for this destination.
                    let staging = destination.deletingLastPathComponent().appendingPathComponent("."+UUID().uuidString+".tmp")
                    defer { try? FileManager.default.removeItem(at:staging) }
                    try FileManager.default.copyItem(at:url,to:staging)
                    if FileManager.default.fileExists(atPath:destination.path) { _ = try FileManager.default.replaceItemAt(destination,withItemAt:staging) }
                    else { try FileManager.default.moveItem(at:staging,to:destination) }
                    if let creditURL {
                        var creditDestination = destination.appendingPathExtension("attribution.txt")
                        if FileManager.default.fileExists(atPath:creditDestination.path) { creditDestination = destination.deletingLastPathComponent().appendingPathComponent(destination.lastPathComponent + "." + UUID().uuidString + ".attribution.txt") }
                        try FileManager.default.copyItem(at:creditURL,to:creditDestination)
                    }
                    reply.send(["ok":true,"error":""])
                } catch { reply.send(["ok":false,"error":error.localizedDescription]) }
            }
            #else
            guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
                  var controller = scene.windows.first(where:{$0.isKeyWindow})?.rootViewController else { throw engine.fail("Open the editor to share this export.") }
            while let presented = controller.presentedViewController { controller = presented }
            let sheet = UIActivityViewController(activityItems:[url] + (creditURL.map { [$0] } ?? []),applicationActivities:nil)
            sheet.popoverPresentationController?.sourceView = controller.view
            sheet.popoverPresentationController?.sourceRect = CGRect(x:controller.view.bounds.midX,y:controller.view.bounds.midY,width:1,height:1)
            sheet.completionWithItemsHandler = { _,completed,_,error in reply.send(["ok":completed,"error":error?.localizedDescription ?? (completed ? "" : "Sharing cancelled. The export remains in this app.")]) }
            controller.present(sheet,animated:true)
            #endif
        } catch { reply.send(["ok":false,"error":error.localizedDescription]) }
    }
}
let exactModule: ExactModule.Type = StudioAudio.self
