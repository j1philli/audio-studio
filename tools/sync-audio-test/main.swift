import Foundation
import AVFoundation
import CryptoKit
let repository=URL(fileURLWithPath:CommandLine.arguments[1]),root=FileManager.default.temporaryDirectory.appendingPathComponent("sync-signal-"+UUID().uuidString)
try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
defer { try? FileManager.default.removeItem(at:root) }
let engine=StudioAudioEngine(data:root,assets:repository.appendingPathComponent("studio/assets")),sync=StudioSyncAudio(engine:engine)
func check(_ condition:Bool,_ message:String) { if !condition { fatalError(message) } }
func fails(_ action:() throws -> Void) { do { try action(); fatalError("Expected guarded failure") } catch {} }
func transfer(_ src:String,_ destination:String) throws -> [String:Any] {
 let info=try sync.request(["op":"syncHash","src":src]),hashes=info["chunks"] as! [String]
 var manifest=info;manifest["op"]="syncDownloadPlan";let plan=try sync.request(manifest),folder=root.appendingPathComponent(String((plan["folder"] as! String).dropFirst(10)))
 for index in hashes.indices { let part=try sync.request(["op":"syncUploadPart","src":src,"hash":info["hash"]!,"bytes":info["bytes"]!,"partHash":hashes[index],"index":index]),file=root.appendingPathComponent(String((part["path"] as! String).dropFirst(10)));try FileManager.default.copyItem(at:file,to:folder.appendingPathComponent(String(index)+".part"));try FileManager.default.removeItem(at:file) }
 manifest["op"]="syncAssemble";manifest["src"]=destination
 _=try sync.request(manifest)
 check(!FileManager.default.fileExists(atPath:folder.path),"Completed download staging was not removed")
 let restored=try sync.request(["op":"syncHash","src":destination]);check(restored["hash"] as! String==info["hash"] as! String,"Restored bytes changed")
 return info
}
let destination="app:/data/recordings/11111111-1111-4111-8111-111111111111.wav",first=try transfer("assets/trial.wav",destination)
let longSrc="app:/data/recordings/22222222-2222-4222-8222-222222222222.wav",url=try engine.resolve(longSrc),frames=(StudioSyncAudio.chunk+22-44)/2
var wav=Data();func text(_ value:String){wav.append(contentsOf:value.utf8)};func u16(_ value:UInt16){var v=value.littleEndian;withUnsafeBytes(of:&v){wav.append(contentsOf:$0)}};func u32(_ value:UInt32){var v=value.littleEndian;withUnsafeBytes(of:&v){wav.append(contentsOf:$0)}}
text("RIFF");u32(UInt32(36+frames*2));text("WAVEfmt ");u32(16);u16(1);u16(1);u32(24000);u32(48000);u16(2);u16(16);text("data");u32(UInt32(frames*2));wav.append(Data(repeating:0,count:frames*2));try wav.write(to:url)
let long=try transfer(longSrc,"app:/data/recordings/33333333-3333-4333-8333-333333333333.wav");check((long["chunks"] as! [String]).count==2,"Short final piece missing")
fails { _=try sync.request(["op":"syncUploadPart","src":longSrc,"hash":long["hash"]!,"bytes":long["bytes"]!,"partHash":String(repeating:"0",count:64),"index":1]) }
// A different valid recording at an existing canonical path is never overwritten.
var collision=first;collision["op"]="syncAssemble";collision["src"]=longSrc
fails { _=try sync.request(collision) }
let still=try sync.request(["op":"syncHash","src":longSrc]);check(still["hash"] as! String==long["hash"] as! String,"Collision overwrote an original")
// Known-path corruption can be restored from verified pieces and retains a backup.
try Data(repeating:0,count:100).write(to:engine.resolve(destination));var repair=first;repair["op"]="syncAssemble";repair["src"]=destination
_=try transfer("assets/trial.wav",destination);check((try sync.request(["op":"syncHash","src":destination]))["hash"] as! String==first["hash"] as! String,"Known original not repaired")
check(try FileManager.default.contentsOfDirectory(atPath:root.appendingPathComponent("sync-backups").path).count==1,"Repair did not preserve its displaced bytes")
// A missing file does not authorize replacing the original identity in its ledger.
try FileManager.default.removeItem(at:engine.resolve(destination))
var wrong=long;wrong["op"]="syncAssemble";wrong["src"]=destination
fails { _=try sync.request(wrong) }
check(!FileManager.default.fileExists(atPath:(try engine.resolve(destination)).path),"Ledger mismatch installed a different recording")
_=try transfer("assets/trial.wav",destination)
print("Native sync: exact bytes, short final piece, bad digest, collision guard and corruption recovery passed")
