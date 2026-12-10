import Foundation
let directory = FileManager.default.temporaryDirectory.appendingPathComponent("audio-cache-"+UUID().uuidString)
try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
defer { try? FileManager.default.removeItem(at:directory) }
let engine = StudioAudioEngine(data:directory,assets:directory)
func cacheFile(_ folder:String,_ stem:String) throws -> URL {
    let target = try engine.directory(folder).appendingPathComponent(stem+".wav")
    _ = FileManager.default.createFile(atPath:target.path,contents:Data())
    let file = try FileHandle(forWritingTo:target);try file.truncate(atOffset:40*1024*1024);try file.close()
    try FileManager.default.setAttributes([.modificationDate:Date().addingTimeInterval(-172800)],ofItemAtPath:target.path)
    return target
}
let unused = try cacheFile("mixes",String(repeating:"a",count:64))
let report = unused.deletingPathExtension().appendingPathExtension("json")
try Data("{}".utf8).write(to:report)
try FileManager.default.setAttributes([.modificationDate:Date().addingTimeInterval(-172800)],ofItemAtPath:report.path)
let active = try cacheFile("mixes",String(repeating:"b",count:64))
let normalized = try cacheFile("normalized",String(engine.normalizedName("assets/trial.wav").dropLast(4)))
// DEV-48: a conversion cached before the mastering converter has the old, unversioned name: never read again,
// and pruned like any unused entry.
let legacy = try cacheFile("normalized",engine.digest("assets/trial.wav"))
let exported = try cacheFile("exports",String(repeating:"c",count:64))
let source = directory.appendingPathComponent("original.wav");try Data([1,2,3]).write(to:source)
let request:[String:Any] = ["limitBytes":64*1024*1024,"plans":[["clips":[["src":"assets/trial.wav"]]]],"protect":["app:/data/mixes/"+active.lastPathComponent]]
let cache = StudioAudioCache(engine:engine),plan = try cache.inspect(request,prune:false)
precondition((plan["canFree"] as! Int64) == 80*1024*1024+2)
let result = try cache.inspect(request,prune:true)
precondition((result["freed"] as! Int64) == 80*1024*1024+2)
precondition(!FileManager.default.fileExists(atPath:unused.path))
precondition(!FileManager.default.fileExists(atPath:legacy.path))
precondition(!FileManager.default.fileExists(atPath:report.path))
for url in [active,normalized,exported,source] { precondition(FileManager.default.fileExists(atPath:url.path)) }
print("PASS: bounded cache pruning preserves active mixes, active conversions, exports and originals")

for n in 1...5 {
 let name=String(format:"episode-%08x.wav",n),path=try engine.directory("exports").appendingPathComponent(name),credit=path.appendingPathExtension("attribution.txt")
 try Data([1,2,3]).write(to:path);try Data([4,5]).write(to:credit)
 for file in [path,credit] { try FileManager.default.setAttributes([.modificationDate:Date().addingTimeInterval(-172800+Double(n))],ofItemAtPath:file.path) }
}
let all=try cache.exports(["keep":0],prune:false);precondition((all["canFree"] as! Int64)==0)
let exports=try cache.exports(["keep":3,"protect":["app:/data/exports/episode-00000001.wav"]],prune:true)
precondition((exports["removed"] as! Int)==1&&(exports["freed"] as! Int64)==5)
precondition(!FileManager.default.fileExists(atPath:directory.appendingPathComponent("exports/episode-00000002.wav").path))
precondition(!FileManager.default.fileExists(atPath:directory.appendingPathComponent("exports/episode-00000002.wav.attribution.txt").path))
precondition(FileManager.default.fileExists(atPath:directory.appendingPathComponent("exports/episode-00000001.wav").path))
precondition(FileManager.default.fileExists(atPath:exported.path))
print("PASS: export copy retention keeps the last three, active copies, unknown files and Everything; credits are removed together")

let beforeDeletion=try cache.mediaStatus(["app:/data/original.wav"]);precondition(beforeDeletion["available"] as! Bool)
try FileManager.default.removeItem(at:source)
let afterDeletion=try cache.mediaStatus(["app:/data/original.wav"]);precondition(!(afterDeletion["available"] as! Bool))
print("PASS: batched recording checks detect deletion on the next call without cached existence")
