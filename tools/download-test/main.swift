import Foundation
import CryptoKit
// Batch downloads (studio/modules/apple/Downloads.swift) against tools/download-test/server.ts.
let base = CommandLine.arguments[1], root = FileManager.default.temporaryDirectory.appendingPathComponent("downloads-"+UUID().uuidString)
try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
defer { try? FileManager.default.removeItem(at:root) }
let engine = StudioAudioEngine(data:root,assets:root), digest = String(repeating:"a",count:64)
try FileManager.default.createDirectory(at:root.appendingPathComponent("sync-transfers/download/"+digest),withIntermediateDirectories:true)
func check(_ condition:Bool,_ message:String) { if !condition { fatalError(message) } }
func sha(_ data:Data) -> String { SHA256.hash(data:data).map { String(format:"%02x",$0) }.joined() }
func run(_ files:[[String:Any]], concurrency:Int = 4, timeout:Double = 30000, base:String = base, cancelAfter:Double? = nil) -> Result<[String:Any],Error> {
    let done = DispatchSemaphore(value:0); var out: Result<[String:Any],Error>!, download = StudioDownloads(engine:engine)
    download.start(["base":base,"authorization":"Bearer test-only","timeout":timeout,"concurrency":concurrency,"files":files],reply:{ out = $0; done.signal() },wrote:{ _ in })
    if let cancelAfter { DispatchQueue.global().asyncAfter(deadline:.now()+cancelAfter) { download.cancel() } }
    done.wait(); return out
}
func kinds(_ result:Result<[String:Any],Error>) -> [String] { (try! result.get()["files"] as! [[String:Any]]).map { $0["ok"] as? Bool == true ? "ok" : $0["kind"] as! String } }
func stats() -> [String:Int] { try! JSONSerialization.jsonObject(with:Data(contentsOf:URL(string:base+"/stats")!)) as! [String:Int] }
// Staging an ended process left an hour ago is swept by the first batch; numbered parts and fresh staging stay.
let old = Date().addingTimeInterval(-7200), stagingFolder = root.appendingPathComponent("sync-transfers/download/"+digest)
for (name,date) in [("download-33333333-3333-4333-8333-333333333333.part.wav",old),(".download-x.part.wav-1.download",old),("download-44444444-4444-4444-8444-444444444444.part.wav",Date())] {
    let url = root.appendingPathComponent(name); try Data([1]).write(to:url); try FileManager.default.setAttributes([.modificationDate:date],ofItemAtPath:url.path)
}
for name in ["30.part",".30.part-1.download","assembly-1.wav"] {
    let url = stagingFolder.appendingPathComponent(name); try Data([1]).write(to:url); try FileManager.default.setAttributes([.modificationDate:old],ofItemAtPath:url.path)
}
func part(_ n:Int, sha256:String? = nil, bytes:Int? = nil, max:Int = 4*1024*1024) -> [String:Any] {
    var file:[String:Any] = ["path":"/v1/sync/audio/\(digest)/parts/\(n)","to":"app:/data/sync-transfers/download/\(digest)/\(n).part","max":max]
    if let sha256 { file["sha256"] = sha256 }; if let bytes { file["bytes"] = bytes }; return file
}
let body = { (n:Int) in Data(repeating:UInt8(n % 251),count:1000+n) }
// Twelve good parts, verified, at most `concurrency` at once; a line recording without a digest.
var files = (0..<6).map { part($0,sha256:sha(body($0)),bytes:1000+$0) } + (14..<20).map { part($0,sha256:sha(body($0))) }
// DEV-48: the bound for a line recording is 700 MiB (a two-hour 44.1 kHz line is 635 MB; recording-download.ts).
files.append(["path":"/v1/audio/11111111-1111-4111-8111-111111111111","to":"app:/data/download-22222222-2222-4222-8222-222222222222.part.wav","max":700*1024*1024])
let started = Date(), good = try run(files,concurrency:4).get()["files"] as! [[String:Any]], took = Date().timeIntervalSince(started)
check(good.allSatisfy { $0["ok"] as? Bool == true }, "good batch failed: \(good)")
check(try Data(contentsOf:root.appendingPathComponent("sync-transfers/download/\(digest)/3.part")) == body(3), "part bytes differ")
check(FileManager.default.fileExists(atPath:root.appendingPathComponent("download-22222222-2222-4222-8222-222222222222.part.wav").path), "line not written")
let most = stats()["most"]!
let left = Set(try FileManager.default.contentsOfDirectory(atPath:root.path)).union(try FileManager.default.contentsOfDirectory(atPath:stagingFolder.path))
check(!left.contains("download-33333333-3333-4333-8333-333333333333.part.wav") && !left.contains(".download-x.part.wav-1.download") && !left.contains(".30.part-1.download") && !left.contains("assembly-1.wav"), "stale staging kept: \(left)")
check(left.contains("download-44444444-4444-4444-8444-444444444444.part.wav") && left.contains("30.part"), "the sweep removed a fresh staging file or a numbered part: \(left)")
check(most >= 2 && most <= 4, "in flight at once: \(most)")
check(took < 13*0.15, "13 files at 150 ms each took \(took) s: not overlapped")
// Failures: wrong digest, wrong size, a 500, a redirect, over the bound; a dropped connection is retried.
let mixed = try run([part(0,sha256:String(repeating:"0",count:64)),part(1,bytes:5),part(7),part(8),part(9),part(10),part(2,max:100)]).get()["files"] as! [[String:Any]]
let kinds = mixed.map { $0["ok"] as? Bool == true ? "ok" : $0["kind"] as! String }
check(kinds == ["integrity","integrity","status","status","bound","ok","bound"], "kinds: \(kinds)")
check(mixed[2]["status"] as? Int == 500 && mixed[3]["status"] as? Int == 302, "statuses: \(mixed)")
check(try Data(contentsOf:root.appendingPathComponent("sync-transfers/download/\(digest)/0.part")) == body(0), "a failed download replaced a good part")
let leftovers = try FileManager.default.contentsOfDirectory(atPath:stagingFolder.path).filter { $0.hasPrefix(".") }
check(leftovers.isEmpty, "staging left behind: \(leftovers)")
// Requests outside the audio routes and app paths, or over the 700 MiB bound, are refused whole.
for bad in [["path":"/v1/library","to":"app:/data/download-22222222-2222-4222-8222-222222222222.part.wav","max":10],
            ["path":"/v1/audio/11111111-1111-4111-8111-111111111111","to":"app:/data/../x.part.wav","max":10],
            ["path":"/v1/audio/11111111-1111-4111-8111-111111111111","to":"app:/data/production.json","max":10],
            ["path":"/v1/audio/11111111-1111-4111-8111-111111111111","to":"app:/data/download-22222222-2222-4222-8222-222222222222.part.wav","max":700*1024*1024+1]] as [[String:Any]] {
    if case .success = run([bad]) { fatalError("accepted \(bad)") }
}
// A slow file that keeps moving finishes (5 s stall limit, 7 s in all); one that stalls fails.
let pace = Date(), paced = kinds(run([part(12,sha256:sha(body(12))),part(13)],timeout:5000))
check(paced == ["ok","network"], "slow and stalled: \(paced)")
check(Date().timeIntervalSince(pace) < 25, "the stall took \(Date().timeIntervalSince(pace)) s")
// A service that cannot be reached ends the batch: the files not started fail without a request.
let dead = Date(), unreachable = kinds(run((20...29).map { part($0) },concurrency:2))
check(unreachable == Array(repeating:"network",count:10), "unreachable: \(unreachable)")
// Two in flight, three tries each, and URLSession itself resends a GET whose connection dropped (up to
// twice): the other eight are never asked.
check(stats()["drops"]! <= 2*3*3, "requests to a dead service: \(stats()["drops"]!)")
check(Date().timeIntervalSince(dead) < 6, "a dead service took \(Date().timeIntervalSince(dead)) s to report")
// Teardown cancels a batch in flight.
let cancelled = kinds(run([part(13),part(14)],concurrency:1,cancelAfter:0.5))
check(cancelled == ["network","network"], "cancelled: \(cancelled)")
// The parts' folder removed by another open's assembly is made again; a symbolic link on the way is refused.
try FileManager.default.removeItem(at:stagingFolder)
check(kinds(run([part(4,sha256:sha(body(4)))])) == ["ok"], "the removed folder was not made again")
let outside = root.deletingLastPathComponent().appendingPathComponent("outside-"+UUID().uuidString), other = String(repeating:"b",count:64)
try FileManager.default.createDirectory(at:outside,withIntermediateDirectories:true); defer { try? FileManager.default.removeItem(at:outside) }
try FileManager.default.createSymbolicLink(at:root.appendingPathComponent("sync-transfers/download/"+other),withDestinationURL:outside)
let linked = kinds(run([["path":"/v1/sync/audio/\(other)/parts/1","to":"app:/data/sync-transfers/download/\(other)/1.part","max":4096]]))
let outsideFiles = try FileManager.default.contentsOfDirectory(atPath:outside.path)
check(linked == ["storage"] && outsideFiles.isEmpty, "wrote through a link: \(linked)")
// The address: a capitalised scheme is the same; plain http only to this device.
check(kinds(run([part(5)],base:base.replacingOccurrences(of:"http://",with:"HTTP://"))) == ["ok"], "capitalised scheme refused")
if case .success = run([part(5)],base:"http://example.com") { fatalError("cleartext to another host accepted") }
print("Native downloads: overlap (\(most) at once, \(String(format:"%.2f",took)) s), digest, size, status, redirect, bound, retry, path, sweep, stall, dead service, cancel, folder, link and address guards passed")
