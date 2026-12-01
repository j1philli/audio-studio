import Foundation
import CryptoKit
#if os(iOS)
import UIKit
#endif

// Cloud audio fetched several files at a time, straight to disk: whole line recordings
// (`/v1/audio/ID` into a `download-*.part.wav` staging file) and 4 MiB parts of synced recordings
// (`/v1/sync/audio/HASH/parts/N` into the folder `syncDownloadPlan` names). The runtime's
// file-streaming fetch runs one request at a time; one request costs a round trip before its first
// byte, so overlapping them is most of the speed. TypeScript sends a batch and reads one result per
// file: its progress moves batch by batch, and a file that failed leaves the others in place for the
// next open to keep. A file appears at its path only complete (and, when a digest is given, verified).
//
// Each of the `concurrency` requests in flight has a session of its own, kept for the process: a
// session multiplexes its requests over one HTTP/2 connection, and separate connections are what
// carry more bytes at once (one connection's window bounds its throughput); kept, they are reused
// from batch to batch without a new TLS handshake.
//
// A request fails only when no byte arrives for `timeout` (a stall), never for being slow: a slow
// link finishes. A file that cannot reach the service ends the batch: the files not yet started fail
// with it rather than each waiting out its own retries.
final class StudioDownloads: NSObject, URLSessionDataDelegate {
    private struct Item { let url:URL; let to:String; let destination:URL; let max:Int; let bytes:Int?; let digest:String?; var attempts = 0 }
    private struct Transfer { var item:Item; let index:Int; let slot:Int; var file:FileHandle?; var staging:URL?; var hasher = SHA256(); var received = 0; var failure:(kind:String,status:Int,message:String)? }
    private static let delays = [0.5, 1.5], widest = 8, stale: TimeInterval = 3600
    // Every batch's events arrive on this one queue, which owns each batch's state.
    private static let queue = DispatchQueue(label:"gg.j1philli.audio.downloads")
    private static let sessions: [URLSession] = (0..<widest).map { _ in
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpMaximumConnectionsPerHost = 1
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.urlCache = nil
        let operations = OperationQueue(); operations.maxConcurrentOperationCount = 1; operations.underlyingQueue = queue
        return URLSession(configuration:configuration,delegate:nil,delegateQueue:operations)
    }
    private var queue: DispatchQueue { Self.queue }
    private let engine: StudioAudioEngine
    private var items: [Item] = []
    private var waiting: [Int] = []
    private var running: [ObjectIdentifier:Transfer] = [:]
    private var busy: [Bool] = []
    private var tasks: [ObjectIdentifier:URLSessionTask] = [:]
    private var results: [[String:Any]] = []
    private var remaining = 0, width = 6, timeout = 60.0, authorization = "", ended = false
    private var reply: ((Result<[String:Any],Error>) -> Void)?
    private var wrote: ((String) -> Void)?

    init(engine: StudioAudioEngine) { self.engine = engine }

    /// `{base, authorization, timeout (ms without a byte), concurrency, files:[{path, to, max, bytes?, sha256?}]}`;
    /// replies `{ok:true, files:[{to, ok, bytes, kind, status, error}]}` in the order asked, where
    /// `kind` is `network` (no reply), `status` (a reply other than 200), `bound` (larger than `max`),
    /// `integrity` (not `bytes` long or not `sha256`), `space` (the device is full) or `storage`
    /// (another failure to write the file). `base` is https, or http to this device only.
    func start(_ request:[String:Any], reply:@escaping (Result<[String:Any],Error>) -> Void, wrote:@escaping (String) -> Void) {
        do {
            guard let text = request["base"] as? String, var parts = URLComponents(string:text), let host = parts.host?.lowercased(),
                  let scheme = parts.scheme?.lowercased(), scheme == "https" || (scheme == "http" && ["127.0.0.1","::1","[::1]","localhost"].contains(host)),
                  parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil else { throw engine.fail("Invalid service address for downloads.") }
            parts.scheme = scheme
            guard let base = parts.url else { throw engine.fail("Invalid service address for downloads.") }
            guard let authorization = request["authorization"] as? String, authorization.count <= 4096,
                  !authorization.contains("\r"), !authorization.contains("\n") else { throw engine.fail("Invalid download credential.") }
            guard let files = request["files"] as? [[String:Any]], !files.isEmpty, files.count <= 64 else { throw engine.fail("Choose between 1 and 64 files to download.") }
            let root = base.absoluteString.hasSuffix("/") ? String(base.absoluteString.dropLast()) : base.absoluteString
            var seen = Set<String>()
            items = try files.map { file in
                guard let path = file["path"] as? String,
                      path.range(of:"^/v1/(audio/[a-fA-F0-9-]{36}|sync/audio/[a-f0-9]{64}/parts/[0-9]{1,3})\\z",options:.regularExpression) != nil,
                      let to = file["to"] as? String,
                      to.range(of:"^app:/data/(download-[a-fA-F0-9-]{36}\\.part\\.wav|sync-transfers/download/[a-f0-9]{64}/[0-9]{1,3}\\.part)\\z",options:.regularExpression) != nil,
                      seen.insert(to).inserted, let max = file["max"] as? Int, max > 0, max <= 400*1024*1024,
                      let url = URL(string:root+path) else { throw engine.fail("Invalid file to download.") }
                let bytes = file["bytes"] as? Int, digest = file["sha256"] as? String
                if let bytes, bytes <= 0 || bytes > max { throw engine.fail("Invalid file to download.") }
                if let digest, digest.range(of:"^[a-f0-9]{64}\\z",options:.regularExpression) == nil { throw engine.fail("Invalid file to download.") }
                return Item(url:url,to:to,destination:try engine.resolve(to),max:max,bytes:bytes,digest:digest)
            }
            self.authorization = authorization
            width = min(Self.widest,max(1,request["concurrency"] as? Int ?? 6))
            timeout = min(600,max(5,(request["timeout"] as? Double ?? 60000)/1000))
        } catch { reply(.failure(error)); return }
        self.reply = reply; self.wrote = wrote
        results = items.map { item in ["to":item.to,"ok":false,"bytes":0,"kind":"","status":0,"error":""] }
        remaining = items.count; waiting = Array(items.indices); busy = Array(repeating:false,count:width)
        Self.hold()
        queue.async { [self] in Self.sweep(engine.data); pump() }
    }

    /// Ends the batch: the files not started fail, those in flight are cancelled (module teardown).
    func cancel() {
        queue.async { [self] in
            end(("network",0,"The download was cancelled."))
            for task in Array(running.keys) { tasks[task]?.cancel() }
        }
    }

    private func pump() {
        while !waiting.isEmpty, let slot = busy.firstIndex(of:false) { launch(waiting.removeFirst(),slot:slot) }
    }

    private func launch(_ index:Int, slot:Int) {
        let item = items[index]
        // URLSession's request timeout is the longest wait for the next byte, not for the whole file.
        var request = URLRequest(url:item.url,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:timeout)
        request.setValue(authorization,forHTTPHeaderField:"Authorization")
        let task = Self.sessions[slot].dataTask(with:request)
        // The task's own delegate: the shared sessions have none, so this batch hears only its tasks.
        task.delegate = self
        busy[slot] = true
        running[ObjectIdentifier(task)] = Transfer(item:item,index:index,slot:slot); tasks[ObjectIdentifier(task)] = task
        task.resume()
    }

    /// The files not started fail with `failure`, and no failed file is tried again.
    private func end(_ failure:(kind:String,status:Int,message:String)) {
        guard !ended else { return }
        ended = true
        let skipped = waiting; waiting = []
        for index in skipped { record(index,bytes:0,failure:failure) }
    }

    private func record(_ index:Int, bytes:Int, failure:(kind:String,status:Int,message:String)?) {
        var result = results[index]
        result["ok"] = failure == nil; result["bytes"] = failure == nil ? bytes : 0
        result["kind"] = failure?.kind ?? ""; result["status"] = failure?.status ?? 200; result["error"] = failure?.message ?? ""
        results[index] = result
        remaining -= 1
        if remaining == 0 { finish() }
    }

    /// A write that failed, as `space` when the device is full, else `storage`.
    private static func stored(_ error:Error) -> (kind:String,status:Int,message:String) {
        let e = error as NSError, underlying = e.userInfo[NSUnderlyingErrorKey] as? NSError
        let full = (e.domain == NSPOSIXErrorDomain && e.code == Int(ENOSPC)) || (e.domain == NSCocoaErrorDomain && e.code == NSFileWriteOutOfSpaceError)
            || (underlying?.domain == NSPOSIXErrorDomain && underlying?.code == Int(ENOSPC))
        return (full ? "space" : "storage",0,e.localizedDescription)
    }
    private static func posix(_ code:Int32) -> Error { NSError(domain:NSPOSIXErrorDomain,code:Int(code),userInfo:[NSLocalizedDescriptionKey:String(cString:strerror(code))]) }

    /// The destination's folder under the data directory, made again if another open's assembly removed
    /// it; a symbolic link on the way (which would lead outside the data directory) is refused.
    private func folder(for to:String) throws -> URL {
        var url = engine.data
        for name in to.dropFirst("app:/data/".count).split(separator:"/").dropLast() {
            url = url.appendingPathComponent(String(name),isDirectory:true)
            if let type = try? FileManager.default.attributesOfItem(atPath:url.path)[.type] as? FileAttributeType {
                guard type == .typeDirectory else { throw Self.posix(ENOTDIR) }
            } else { try FileManager.default.createDirectory(at:url,withIntermediateDirectories:false) }
        }
        return url
    }

    func urlSession(_ session:URLSession, dataTask:URLSessionDataTask, didReceive response:URLResponse, completionHandler:@escaping (URLSession.ResponseDisposition) -> Void) {
        guard var transfer = running[ObjectIdentifier(dataTask)] else { completionHandler(.cancel); return }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status != 200 { transfer.failure = ("status",status,"The service answered \(status).") }
        else if response.expectedContentLength > Int64(transfer.item.max) { transfer.failure = ("bound",status,"The file exceeds its bound.") }
        else {
            do {
                let staging = try folder(for:transfer.item.to).appendingPathComponent("."+transfer.item.destination.lastPathComponent+"-"+UUID().uuidString+".download")
                guard FileManager.default.createFile(atPath:staging.path,contents:nil) else { throw Self.posix(errno == 0 ? EIO : errno) }
                transfer.staging = staging; transfer.file = try FileHandle(forWritingTo:staging)
            } catch { transfer.failure = Self.stored(error) }
        }
        running[ObjectIdentifier(dataTask)] = transfer
        completionHandler(transfer.failure == nil ? .allow : .cancel)
    }

    func urlSession(_ session:URLSession, dataTask:URLSessionDataTask, didReceive data:Data) {
        guard var transfer = running[ObjectIdentifier(dataTask)], transfer.failure == nil, let file = transfer.file else { return }
        transfer.received += data.count
        if transfer.received > transfer.item.max { transfer.failure = ("bound",200,"The file exceeds its bound."); dataTask.cancel() }
        else {
            do { try file.write(contentsOf:data); transfer.hasher.update(data:data) }
            catch { transfer.failure = Self.stored(error); dataTask.cancel() }
        }
        running[ObjectIdentifier(dataTask)] = transfer
    }

    // A redirect is refused (its 3xx is the reply): the runtime checks each hop against the app's grants,
    // and this path has no grants to check it against.
    func urlSession(_ session:URLSession, task:URLSessionTask, willPerformHTTPRedirection response:HTTPURLResponse, newRequest request:URLRequest, completionHandler:@escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session:URLSession, task:URLSessionTask, didCompleteWithError error:Error?) {
        guard var transfer = running.removeValue(forKey:ObjectIdentifier(task)) else { return }
        tasks.removeValue(forKey:ObjectIdentifier(task))
        try? transfer.file?.close(); transfer.file = nil
        let discard = { if let staging = transfer.staging { try? FileManager.default.removeItem(at:staging) } }
        if transfer.failure == nil, let error {
            let code = (error as NSError).code
            // A stall is tried once more (a connection the app's suspension cut); a lost connection twice.
            if !ended, (error as NSError).domain == NSURLErrorDomain, transfer.item.attempts < (code == NSURLErrorTimedOut ? 1 : Self.delays.count),
               [NSURLErrorNetworkConnectionLost,NSURLErrorTimedOut,NSURLErrorNotConnectedToInternet,NSURLErrorCannotConnectToHost,NSURLErrorCannotFindHost,NSURLErrorDNSLookupFailed].contains(code) {
                // It keeps its slot while it waits, so no other file starts against a service that may be gone.
                var item = transfer.item; item.attempts += 1; items[transfer.index] = item
                let index = transfer.index, slot = transfer.slot
                queue.asyncAfter(deadline:.now()+Self.delays[item.attempts-1]) { [self] in
                    if ended { busy[slot] = false; record(index,bytes:0,failure:("network",0,error.localizedDescription)) } else { launch(index,slot:slot) }
                }
                discard()
                return
            }
            transfer.failure = ("network",0,error.localizedDescription)
            end(transfer.failure!)
        }
        if transfer.failure == nil {
            let digest = transfer.hasher.finalize().map { String(format:"%02x",$0) }.joined()
            if transfer.received == 0 || (transfer.item.bytes != nil && transfer.received != transfer.item.bytes) || (transfer.item.digest != nil && digest != transfer.item.digest) {
                transfer.failure = ("integrity",200,"The downloaded file is incomplete.")
            } else if let staging = transfer.staging {
                // rename(2) replaces in one step: an open that was left and one tapped again may both fetch a part.
                if rename(staging.path,transfer.item.destination.path) != 0 { transfer.failure = Self.stored(Self.posix(errno)) }
            }
        }
        discard()
        busy[transfer.slot] = false
        record(transfer.index,bytes:transfer.received,failure:transfer.failure)
        pump()
    }

    private func finish() {
        if results.contains(where:{ ($0["ok"] as? Bool) == true && ($0["to"] as? String ?? "").hasPrefix("app:/data/sync-transfers/") }) { wrote?("app:/data/sync-transfers") }
        reply?(.success(["ok":true,"files":results])); reply = nil
        Self.release()
    }

    // Staging that an ended process left (iOS ended the app mid-download): a line's `download-*.part.wav`
    // and this file's `.NAME-UUID.download`, and an assembly's `assembly-*.wav`, an hour old or more.
    // Numbered parts (`N.part`) stay: they are what the next open resumes from. Once per process.
    private static var swept = false
    private static func sweep(_ data:URL) {
        guard !swept else { return }
        swept = true
        let files = FileManager.default, cutoff = Date().addingTimeInterval(-stale)
        func clean(_ folder:URL, _ name:(String) -> Bool) {
            for entry in (try? files.contentsOfDirectory(atPath:folder.path)) ?? [] where name(entry) {
                let url = folder.appendingPathComponent(entry)
                guard let info = try? files.attributesOfItem(atPath:url.path), info[.type] as? FileAttributeType == .typeRegular,
                      let modified = info[.modificationDate] as? Date, modified < cutoff else { continue }
                try? files.removeItem(at:url)
            }
        }
        let staged = { (name:String) in name.hasPrefix(".") && name.hasSuffix(".download") }
        clean(data) { staged($0) || ($0.hasPrefix("download-") && $0.hasSuffix(".part.wav")) }
        let transfers = data.appendingPathComponent("sync-transfers/download",isDirectory:true)
        for hash in (try? files.contentsOfDirectory(atPath:transfers.path)) ?? [] where hash.range(of:"^[a-f0-9]{64}\\z",options:.regularExpression) != nil {
            let folder = transfers.appendingPathComponent(hash,isDirectory:true)
            guard (try? files.attributesOfItem(atPath:folder.path)[.type] as? FileAttributeType) == .typeDirectory else { continue }
            clean(folder) { staged($0) || ($0.hasPrefix("assembly-") && $0.hasSuffix(".wav")) }
        }
    }

    // One background-time assertion spans a whole download, batch after batch: it is released a few
    // seconds after the last batch ends, so the gap while TypeScript asks for the next one keeps it.
    private static var holders = 0, generation = 0
    #if os(iOS)
    private static var background = UIBackgroundTaskIdentifier.invalid
    #endif
    private static func hold() {
        DispatchQueue.main.async {
            holders += 1; generation += 1
            #if os(iOS)
            // Leaving the app mid-download keeps it running for the time iOS allows; past that the app is
            // suspended, a request fails, and the next open resumes from the files already here.
            if background == .invalid { background = UIApplication.shared.beginBackgroundTask(withName:"Download episode audio") { endBackground() } }
            #endif
        }
    }
    private static func release() {
        DispatchQueue.main.async {
            holders -= 1
            let mine = generation
            DispatchQueue.main.asyncAfter(deadline:.now()+5) {
                guard holders == 0, generation == mine else { return }
                #if os(iOS)
                endBackground()
                #endif
            }
        }
    }
    #if os(iOS)
    private static func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background); background = .invalid
    }
    #endif
}
