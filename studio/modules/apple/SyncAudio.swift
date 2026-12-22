import Foundation
import AVFoundation
import CryptoKit

// File-sized work stays outside the JavaScript heap. Only manifests cross the bridge.
final class StudioSyncAudio {
    static let chunk = 4 * 1024 * 1024
    static let limit = 800 * 1024 * 1024
    private let engine: StudioAudioEngine
    private var known: [String:String]?
    /// A recording's hashes, by path, size and modification date: one sharing asks for them several times over.
    private var hashed: [String:(size:Int,modified:Date,digest:String,bytes:Int,chunks:[String],duration:Double)] = [:]
    init(engine: StudioAudioEngine) { self.engine = engine }
    private func hex(_ digest: SHA256.Digest) -> String { digest.map { String(format:"%02x",$0) }.joined() }
    private func hash(_ value: Any?) throws -> String {
        guard let value = value as? String, value.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil else { throw engine.fail("Invalid recording digest.") }
        return value
    }
    private func source(_ value: Any?) throws -> (String,URL) {
        guard let src = value as? String, src.range(of:"^(assets/[A-Za-z0-9_-]+\\.wav|app:/data/(recordings/)?[a-fA-F0-9-]{36}\\.wav)$",options:.regularExpression) != nil else { throw engine.fail("Choose an original session recording to sync.") }
        return (src,try engine.resolve(src))
    }
    private func ledger() throws -> [String:String] {
        if let known { return known }
        let path = engine.data.appendingPathComponent("sync-recordings.json")
        if !FileManager.default.fileExists(atPath:path.path) { known = [:]; return [:] }
        guard let data = try JSONSerialization.jsonObject(with:Data(contentsOf:path)) as? [String:String] else { throw engine.fail("The recording identity cache needs to be restored before syncing.") }
        known = data; return data
    }
    private func remember(_ src:String,_ digest:String) throws {
        var all = try ledger()
        if let previous = all[src], previous != digest { throw engine.fail("An original recording changed on this device. Restore its known cloud copy before syncing.") }
        if all[src] == digest { return }
        all[src] = digest
        try JSONSerialization.data(withJSONObject:all,options:[.sortedKeys]).write(to:engine.data.appendingPathComponent("sync-recordings.json"),options:.atomic)
        known = all
    }
    private func scan(_ url:URL,maximum:Int=limit) throws -> (String,Int,[String]) {
        let input = try FileHandle(forReadingFrom:url); defer { try? input.close() }
        var whole = SHA256(), piece = SHA256(), bytes = 0, inPiece = 0, pieces:[String] = []
        while let data = try input.read(upToCount:65536), !data.isEmpty {
            bytes += data.count
            guard bytes <= maximum else { throw engine.fail("This recording exceeds the sync transfer limit.") }
            whole.update(data:data)
            var at = 0
            while at < data.count {
                let count = min(Self.chunk-inPiece,data.count-at)
                piece.update(data:data.subdata(in:at..<(at+count))); at += count; inPiece += count
                if inPiece == Self.chunk { pieces.append(hex(piece.finalize())); piece = SHA256(); inPiece = 0 }
            }
        }
        if inPiece > 0 { pieces.append(hex(piece.finalize())) }
        guard bytes > 0 else { throw engine.fail("The recording is empty or incomplete.") }
        return (hex(whole.finalize()),bytes,pieces)
    }
    private func duration(_ url:URL) throws -> Double {
        let file = try AVAudioFile(forReading:url), f = file.fileFormat, d = Double(file.length)/f.sampleRate
        guard f.streamDescription.pointee.mFormatID == kAudioFormatLinearPCM,
              f.streamDescription.pointee.mBitsPerChannel == 16, (1...2).contains(f.channelCount),
              f.sampleRate >= 8000, f.sampleRate <= 192000, d.isFinite, d > 0, d <= 7200 else { throw engine.fail("Sync requires a complete mono or stereo PCM16 recording.") }
        return d
    }
    private func folder(_ digest:String) throws -> URL { try engine.directory("sync-transfers/download/"+digest) }
    private func manifest(_ request:[String:Any]) throws -> (String,Int,Double,[String]) {
        let digest = try hash(request["hash"])
        guard let bytes = request["bytes"] as? Int, bytes > 44, bytes <= Self.limit,
              let expected = request["duration"] as? Double, expected.isFinite, expected > 0, expected <= 7200,
              let chunks = request["chunks"] as? [String], chunks.count == (bytes+Self.chunk-1)/Self.chunk else { throw engine.fail("Invalid recording transfer manifest.") }
        for item in chunks { _ = try hash(item) }
        return (digest,bytes,expected,chunks)
    }
    func request(_ request:[String:Any]) throws -> [String:Any] {
        switch request["op"] as? String {
        case "syncHash":
            let (src,url) = try source(request["src"]), attributes = try? FileManager.default.attributesOfItem(atPath:url.path)
            let size = (attributes?[.size] as? NSNumber)?.intValue ?? -1, modified = attributes?[.modificationDate] as? Date
            let d: Double, digest: String, bytes: Int, chunks: [String]
            if let seen = hashed[url.path], seen.size == size, seen.modified == modified { (digest,bytes,chunks,d) = (seen.digest,seen.bytes,seen.chunks,seen.duration) }
            else { d = try duration(url); (digest,bytes,chunks) = try scan(url) }
            if let expected = request["expectedHash"] as? String, expected != digest { throw engine.fail("This device has a different recording at the same path. Both branches have been kept.") }
            try remember(src,digest)
            if let modified { hashed[url.path] = (size,modified,digest,bytes,chunks,d) }
            return ["ok":true,"src":src,"hash":digest,"bytes":bytes,"duration":d,"chunks":chunks]
        case "syncUploadPart":
            let (_,url) = try source(request["src"]), digest = try hash(request["hash"]), expected = try hash(request["partHash"])
            guard let index = request["index"] as? Int, index >= 0, index < 200,
                  let bytes = request["bytes"] as? Int, bytes > 44, bytes <= Self.limit, index*Self.chunk < bytes else { throw engine.fail("Choose a valid recording part.") }
            let size = (try FileManager.default.attributesOfItem(atPath:url.path)[.size] as? NSNumber)?.intValue ?? 0
            guard size == bytes else { throw engine.fail("The recording changed during its upload. Your episode is unchanged.") }
            let input = try FileHandle(forReadingFrom:url); defer { try? input.close() }; try input.seek(toOffset:UInt64(index*Self.chunk))
            let count = min(Self.chunk,bytes-index*Self.chunk), data = try input.read(upToCount:count) ?? Data()
            guard data.count == count, hex(SHA256.hash(data:data)) == expected else { throw engine.fail("A recording part changed during upload. Your episode is unchanged.") }
            let directory = try engine.directory("sync-transfers/upload"), name = digest+"-"+String(index)+".part"
            try data.write(to:directory.appendingPathComponent(name),options:.atomic)
            return ["ok":true,"path":"app:/data/sync-transfers/upload/"+name,"bytes":count]
        case "syncDownloadPlan":
            let (digest,bytes,_,chunks) = try manifest(request), dir = try folder(digest)
            var present:[Int] = []
            for index in chunks.indices {
                let file = dir.appendingPathComponent(String(index)+".part"), size = (try? FileManager.default.attributesOfItem(atPath:file.path)[.size] as? NSNumber)?.intValue ?? 0
                if size == min(Self.chunk,bytes-index*Self.chunk) { present.append(index) }
            }
            return ["ok":true,"present":present,"folder":"app:/data/sync-transfers/download/"+digest]
        case "syncAssemble":
            let (digest,bytes,expected,chunks) = try manifest(request), (src,destination) = try source(request["src"])
            if FileManager.default.fileExists(atPath:destination.path), let existing = try? scan(destination), existing.0 == digest {
                try remember(src,digest); try? FileManager.default.removeItem(at:folder(digest)); return ["ok":true,"src":src,"duration":try duration(destination)]
            }
            let previous = try ledger()[src]
            if let previous, previous != digest { throw engine.fail("A different original recording is already assigned to this path. Both branches have been kept.") }
            guard !src.hasPrefix("assets/") else { throw engine.fail("This branch uses a different bundled recording. Both versions are kept; update the app before opening it.") }
            if FileManager.default.fileExists(atPath:destination.path), previous != digest { throw engine.fail("A different local recording already uses this path. Both branches are kept.") }
            let dir = try folder(digest), staging = dir.appendingPathComponent("assembly-"+UUID().uuidString+".wav")
            _ = FileManager.default.createFile(atPath:staging.path,contents:nil)
            defer { try? FileManager.default.removeItem(at:staging) }
            let output = try FileHandle(forWritingTo:staging); defer { try? output.close() }
            var whole = SHA256(), total = 0
            for index in chunks.indices {
                let part = dir.appendingPathComponent(String(index)+".part")
                let info = try scan(part,maximum:Self.chunk)
                guard info.0 == chunks[index], info.1 == min(Self.chunk,bytes-index*Self.chunk) else { try? FileManager.default.removeItem(at:part); throw engine.fail("A downloaded recording part is incomplete. Resume to repair it without generation.") }
                let input = try FileHandle(forReadingFrom:part); defer { try? input.close() }
                while let data = try input.read(upToCount:65536), !data.isEmpty { total += data.count; guard total <= bytes else { throw engine.fail("The recording exceeds its manifest.") }; whole.update(data:data); try output.write(contentsOf:data) }
                try input.close()
            }
            try output.synchronize(); try output.close()
            guard total == bytes, hex(whole.finalize()) == digest, abs(try duration(staging)-expected) <= 3/44100 else { throw engine.fail("The downloaded recording does not match this branch. Your original audio is unchanged.") }
            try FileManager.default.createDirectory(at:destination.deletingLastPathComponent(),withIntermediateDirectories:true)
            hashed[destination.path] = nil
            if FileManager.default.fileExists(atPath:destination.path) {
                let backup = try engine.directory("sync-backups").appendingPathComponent(UUID().uuidString+".wav")
                do { try FileManager.default.linkItem(at:destination,to:backup) } catch { try FileManager.default.copyItem(at:destination,to:backup) }
                _ = try FileManager.default.replaceItemAt(destination,withItemAt:staging)
            } else { try FileManager.default.moveItem(at:staging,to:destination) }
            try remember(src,digest)
            try? FileManager.default.removeItem(at:dir)
            return ["ok":true,"src":src,"duration":expected]
        default: throw engine.fail("Unknown recording sync operation.")
        }
    }
}
