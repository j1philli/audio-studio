import Foundation
import AVFoundation

let root = URL(fileURLWithPath:CommandLine.arguments[1])
let scratch = root.appendingPathComponent(".tools/audio-engine-test/" + UUID().uuidString)
try FileManager.default.createDirectory(at:scratch,withIntermediateDirectories:true)
let testAssets = scratch.appendingPathComponent("assets")
try FileManager.default.copyItem(at:root.appendingPathComponent("studio/assets"),to:testAssets)
let engine = StudioAudioEngine(data:scratch,assets:testAssets)
func check(_ value:Bool,_ message:String) { if !value { fatalError(message) }; print("PASS " + message) }
func tone(_ name:String,amplitude:Float) throws {
 let format = AVAudioFormat(standardFormatWithSampleRate:44100,channels:2)!
 let file = try AVAudioFile(forWriting:scratch.appendingPathComponent(name),settings:format.settings)
 let buffer = AVAudioPCMBuffer(pcmFormat:format,frameCapacity:44100)!
 buffer.frameLength = 44100
 for c in 0..<2 { for i in 0..<44100 { buffer.floatChannelData![c][i] = amplitude * sin(Float(i)*2*Float.pi*440/44100) } }
 try file.write(from:buffer)
}
try tone("tone-a.wav",amplitude:0.4); try tone("tone-b.wav",amplitude:0.3)
func spec(_ gain:Double) -> [String:Any] { ["duration":1.5,"clips":[
 ["src":"app:/data/tone-a.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0],
 ["src":"app:/data/tone-b.wav","start":0.5,"sourceStart":0.25,"sourceEnd":0.75,"gain":gain]
]] }
let result = try engine.render(spec(1))
let cached = try engine.resolve(result["src"] as! String)
try FileManager.default.removeItem(at:cached.deletingPathExtension().appendingPathExtension("json"))
let rebuilt = try engine.render(spec(1))
check(rebuilt["src"] as? String == result["src"] as? String,"a cached WAV with a missing report is regenerated atomically")
check(abs((result["peak"] as! Double)-0.7)<0.002,"overlapping independent recordings sum at the correct time")
check(result["frames"] as! Int64 == 66150,"render duration is sample accurate and includes trailing silence")
let silentSecond = try engine.render(spec(0))
check(abs((silentSecond["peak"] as! Double)-0.4)<0.002,"muted clips contribute no samples")
let file = try AVAudioFile(forReading:engine.resolve(result["src"] as! String))
file.framePosition = 50000
let silence = AVAudioPCMBuffer(pcmFormat:file.processingFormat,frameCapacity:4096)!
try file.read(into:silence)
check((0..<Int(silence.frameLength)).allSatisfy { abs(silence.floatChannelData![0][$0])<0.0001 },"gaps render as actual silence")
var loud = spec(1); var clips = loud["clips"] as! [[String:Any]]
clips.append(clips[0]); clips.append(clips[0]); loud["clips"] = clips
let clipped = try engine.render(loud)
check(clipped["clipped"] as! Int > 0 && clipped["peak"] as! Double > 1,"clipping is detected before output is safely bounded")
let exported = try engine.export(result["src"] as! String,format:"mp3")
check(exported["bytes"] as! Int64 > 1000,"offline MP3 encoder writes a nonempty file")
// DEV-48: app MP3 exports are 320 kbps CBR (1.5 s of audio is about 60 KB at 320 kbps, about 36 KB at 192).
check(exported["bytes"] as! Int64 > 52_000,"app MP3 exports encode at 320 kbps")
print("MP3 " + (try engine.resolve(exported["src"] as! String)).path)
let wav = try engine.export(result["src"] as! String,format:"wav")
check(try Data(contentsOf:engine.resolve(wav["src"] as! String)) == Data(contentsOf:engine.resolve(result["src"] as! String)),"WAV export is exactly the reviewed mix")
do { _ = try engine.resolve("app:/data/../outside.wav"); fatalError("path escaped") } catch { print("PASS paths cannot escape the session directory") }
// A device keeps app data under /private/var, which iOS shortens to /var only for paths that already
// exist. A file about to be created in a new folder (a downloaded music track in recordings/) must still
// resolve inside the data directory (2026-11-19 "Invalid audio path." on iPhone).
do {
 let temp = URL(fileURLWithPath:NSTemporaryDirectory()).resolvingSymlinksInPath()
 let privateRoot = URL(fileURLWithPath:(temp.path.hasPrefix("/private") ? "" : "/private") + temp.path).appendingPathComponent("audio-engine-private-" + UUID().uuidString)
 try FileManager.default.createDirectory(at:privateRoot,withIntermediateDirectories:true)
 let device = StudioAudioEngine(data:privateRoot,assets:testAssets)
 let fresh = try device.resolve("app:/data/recordings/5e822ab2-b8ed-4ce5-b778-dfae4324d34d.wav")
 check(fresh.lastPathComponent == "5e822ab2-b8ed-4ce5-b778-dfae4324d34d.wav" && fresh.deletingLastPathComponent().lastPathComponent == "recordings", "a not-yet-created recordings/ file resolves under a /private data root")
 for bad in ["app:/data/","app:/data//x.wav","app:/data/recordings/../../x.wav","app:/data/./x.wav","app:/data/a//b.wav"] {
  do { _ = try device.resolve(bad); fatalError("accepted " + bad) } catch { print("PASS refuses " + bad) }
 }
 try? FileManager.default.removeItem(at:privateRoot)
}

// DEV-48: a downloaded voice line may be 24 kHz (older lines) or 44.1 kHz; other formats are refused.
func voiceFormat(_ rate:Double,_ channels:AVAudioChannelCount,_ bits:Int = 16) -> AVAudioFormat {
 AVAudioFormat(settings:[AVFormatIDKey:kAudioFormatLinearPCM,AVSampleRateKey:rate,AVNumberOfChannelsKey:channels,AVLinearPCMBitDepthKey:bits,AVLinearPCMIsFloatKey:false,AVLinearPCMIsBigEndianKey:false])!
}
check(StudioAudioEngine.isVoiceLine(voiceFormat(24000,1)) && StudioAudioEngine.isVoiceLine(voiceFormat(44100,1)) && StudioAudioEngine.isVoiceLine(voiceFormat(48000,1)),"24, 44.1 and 48 kHz mono PCM16 voice lines are accepted downloads")
check(!StudioAudioEngine.isVoiceLine(voiceFormat(44100,2)) && !StudioAudioEngine.isVoiceLine(voiceFormat(22050,1)) && !StudioAudioEngine.isVoiceLine(voiceFormat(44100,1,24)),"stereo, 22.05 kHz and 24-bit downloads are not voice lines")
let fixture = try engine.normalized("assets/trial.wav")
let original = try AVAudioFile(forReading:testAssets.appendingPathComponent("trial.wav"))
let normalized = try AVAudioFile(forReading:fixture)
check(abs(Double(normalized.length)/44100-Double(original.length)/original.processingFormat.sampleRate)<0.0001,"24 kHz mono imports retain their duration at 44.1 kHz stereo")
// DEV-48: the mastering converter keeps a 24 kHz voice line's top octave (the default converter lost about
// 8 dB at 11 kHz), and a 44.1 kHz PCM16 source is not resampled: every sample survives bit-exact.
func pcm16(_ name:String,rate:Double,channels:AVAudioChannelCount,frames:Int,_ value:(Int,Int)->Float) throws -> String {
 let settings:[String:Any] = [AVFormatIDKey:kAudioFormatLinearPCM,AVSampleRateKey:rate,AVNumberOfChannelsKey:channels,AVLinearPCMBitDepthKey:16,AVLinearPCMIsFloatKey:false,AVLinearPCMIsBigEndianKey:false]
 let file = try AVAudioFile(forWriting:scratch.appendingPathComponent(name),settings:settings,commonFormat:.pcmFormatInt16,interleaved:true)
 let buffer = AVAudioPCMBuffer(pcmFormat:file.processingFormat,frameCapacity:AVAudioFrameCount(frames))!
 buffer.frameLength = AVAudioFrameCount(frames)
 for i in 0..<frames { for c in 0..<Int(channels) { buffer.int16ChannelData![0][i*Int(channels)+c] = Int16((value(i,c)*32767).rounded()) } }
 try file.write(from:buffer)
 return "app:/data/" + name
}
func samples(_ url:URL) throws -> [Float] {
 let file = try AVAudioFile(forReading:url),buffer = AVAudioPCMBuffer(pcmFormat:file.processingFormat,frameCapacity:AVAudioFrameCount(file.length))!
 try file.read(into:buffer)
 return (0..<Int(buffer.frameLength)).map { buffer.floatChannelData![0][$0] }
}
do {
 let voice = try pcm16("voice-11k.wav",rate:24000,channels:1,frames:24000) { i,_ in 0.5*sin(2*Float.pi*11000*Float(i)/24000) }
 let up = try samples(engine.normalized(voice)),middle = up[11025..<33075]
 let rms = sqrt(middle.reduce(0) { $0+$1*$1 }/Float(middle.count)),level = 20*log10(rms/(0.5/sqrt(2)))
 check(abs(level)<0.1,"an 11 kHz tone in a 24 kHz voice line keeps its level through 44.1 kHz normalization (\(String(format:"%.2f",level)) dB)")
 // The whole line arrives: iOS's mastering converter stopped 33 frames short of the end unless fed past it.
 let odd = try pcm16("voice-odd.wav",rate:24000,channels:1,frames:109_894) { i,_ in 0.5*sin(2*Float.pi*440*Float(i)/24000) }
 let oddLength = try AVAudioFile(forReading:engine.normalized(odd)).length
 check(up.count == 44100 && oddLength == 201_930,"a 24 kHz line normalizes to its full length at 44.1 kHz (\(up.count) of 44100, \(oddLength) of 201930 frames)")
 let music = try pcm16("music-44k.wav",rate:44100,channels:2,frames:44100) { i,c in Float((i*7919+c*104729)%65535-32767)/32767*0.9 }
 let sourceBuffer = AVAudioPCMBuffer(pcmFormat:AVAudioFormat(commonFormat:.pcmFormatInt16,sampleRate:44100,channels:2,interleaved:true)!,frameCapacity:44100)!
 let converted = try AVAudioFile(forReading:engine.normalized(music),commonFormat:.pcmFormatInt16,interleaved:true),convertedBuffer = AVAudioPCMBuffer(pcmFormat:converted.processingFormat,frameCapacity:44100)!
 let raw = try AVAudioFile(forReading:engine.resolve(music),commonFormat:.pcmFormatInt16,interleaved:true)
 try raw.read(into:sourceBuffer);try converted.read(into:convertedBuffer)
 check(sourceBuffer.frameLength == convertedBuffer.frameLength && (0..<Int(sourceBuffer.frameLength)*2).allSatisfy { sourceBuffer.int16ChannelData![0][$0] == convertedBuffer.int16ChannelData![0][$0] },"44.1 kHz stereo PCM16 music normalizes bit-exact")
}
// A 44.1 kHz PCM16 recording is mixed in place, with no converted copy, and sounds sample for sample as its copy did.
do {
 func mixed(_ src:String) throws -> [Float] {
  let mix = try StudioAudioEngine.Mix(engine:engine,spec:["duration":1.0,"clips":[["id":"a","src":src,"start":0.1,"sourceStart":0.05,"sourceEnd":0.85,"gain":0.8]]])
  var out:[Float] = [],at:Int64 = 0
  while at < mix.frames { let count = Int(min(1024,mix.frames-at)),block = try mix.fill(at:at,count:count); for c in 0..<2 { out += (0..<count).map { block.floatChannelData![c][$0] } }; at += Int64(count) }
  return out
 }
 for channels in [AVAudioChannelCount(1),2] {
  let name = "plain-\(channels).wav",src = try pcm16(name,rate:44100,channels:channels,frames:44100) { i,c in Float((i*7919+c*104729)%65535-32767)/32767*0.9 }
  let direct = try mixed(src)
  check(try engine.plain(engine.resolve(src)) && !FileManager.default.fileExists(atPath:scratch.appendingPathComponent("normalized/"+engine.normalizedName(src)).path),"a \(channels)-channel 44.1 kHz PCM16 recording is mixed in place, with no second copy")
  let copy = "app:/data/"+"copy-\(channels).wav"
  try FileManager.default.copyItem(at:engine.normalized(src),to:engine.resolve(copy))
  let copied = try mixed(copy)
  check(direct.contains { $0 != 0 } && direct == copied,"a \(channels)-channel recording mixed in place matches its converted copy exactly")
 }
 let float = try AVAudioFile(forWriting:scratch.appendingPathComponent("float.wav"),settings:voiceFormat(24000,1).settings)
 check(try !engine.plain(float.url) && !engine.plain(engine.resolve("assets/trial.wav")) && !engine.plain(scratch.appendingPathComponent("missing.wav")),"24 kHz lines and missing files are not mixed in place")
}
// Recordings convert ahead of the player's queue: a pause sent while an episode is still converting is answered first.
do {
 let sources = try (0..<6).map { n in try pcm16("ahead-\(n).wav",rate:24000,channels:1,frames:24000*20) { i,_ in 0.3*sin(Float(i*(n+3))/40) } }
 let spec:[String:Any] = ["duration":120.0,"clips":sources.enumerated().map { n,src in ["id":"\(n)","src":src,"start":Double(n)*20,"sourceStart":0.0,"sourceEnd":20.0,"gain":1.0] as [String:Any] }]
 let live = StudioLiveAudio(storage:engine),lock = NSLock(),done = DispatchSemaphore(value:0)
 var order:[String] = [],prepared:[String:Any] = [:],superseded:[String:Any] = [:]
 func note(_ name:String,_ answer:[String:Any]) { lock.lock(); order.append(name); if name == "configure" { prepared = answer }; if name == "older" { superseded = answer }; lock.unlock(); done.signal() }
 live.request(["command":"configure","source":"episode:ahead","revision":1,"spec":spec,"ticket":1.0]) { note("configure",$0) }
 live.request(["command":"pause","ticket":2.0]) { note("pause",$0) }
 done.wait();done.wait()
 check(order == ["pause","configure"] && prepared["ok"] as? Bool == true && prepared["ready"] as? Bool == true,"a pause is answered while recordings convert, and the episode is ready after it")
 check(sources.allSatisfy { FileManager.default.fileExists(atPath:scratch.appendingPathComponent("normalized/"+engine.normalizedName($0)).path) },"every recording that needs it is converted")
 let later = try (0..<6).map { n in try pcm16("later-\(n).wav",rate:24000,channels:1,frames:24000*20) { i,_ in 0.3*sin(Float(i*(n+5))/40) } }
 let slow:[String:Any] = ["duration":120.0,"clips":later.enumerated().map { n,src in ["id":"\(n)","src":src,"start":Double(n)*20,"sourceStart":0.0,"sourceEnd":20.0,"gain":1.0] as [String:Any] }]
 live.request(["command":"configure","source":"episode:older","revision":1,"spec":slow,"ticket":3.0]) { note("older",$0) }
 live.request(["command":"configure","source":"episode:ahead","revision":1,"spec":spec,"ticket":4.0]) { note("configure",$0) }
 done.wait();done.wait()
 check(superseded["ok"] as? Bool == false && superseded["source"] as? String == "episode:older" && prepared["ok"] as? Bool == true && prepared["source"] as? String == "episode:ahead","an episode left while it converts gives way to the one chosen after it")
 // Chosen, left and chosen again: only the last preparation lands, whichever episode the player held before.
 live.request(["command":"configure","source":"episode:older","revision":1,"spec":slow,"ticket":5.0]) { note("older",$0) }
 live.request(["command":"configure","source":"episode:ahead","revision":1,"spec":spec,"ticket":6.0]) { note("configure",$0) }
 done.wait();done.wait()
 live.request(["command":"configure","source":"episode:older","revision":1,"spec":slow,"ticket":5.0]) { note("older",$0) }
 done.wait()
 let kept = live.command(["command":"status"])
 check(superseded["ok"] as? Bool == false && kept["source"] as? String == "episode:ahead" && kept["ready"] as? Bool == true,"a preparation that arrives after a newer one neither replaces nor cancels it")
}
let rampFormat = AVAudioFormat(standardFormatWithSampleRate:44100,channels:2)!
do {
 let ramp = try AVAudioFile(forWriting:scratch.appendingPathComponent("steps.wav"),settings:rampFormat.settings)
 let buffer = AVAudioPCMBuffer(pcmFormat:rampFormat,frameCapacity:44100)!
 buffer.frameLength = 44100
 for c in 0..<2 { for i in 0..<44100 { buffer.floatChannelData![c][i] = i<22050 ? 0.2 : 0.6 } }
 try ramp.write(from:buffer)
}
let trimmed = try engine.render(["duration":1.0,"clips":[["src":"app:/data/steps.wav","start":0.25,"sourceStart":0.5,"sourceEnd":1.0,"gain":0.5]]])
let trimFile = try AVAudioFile(forReading:engine.resolve(trimmed["src"] as! String))
trimFile.framePosition = 13230
let trimBuffer = AVAudioPCMBuffer(pcmFormat:trimFile.processingFormat,frameCapacity:1)!
try trimFile.read(into:trimBuffer,frameCount:1)
check(abs(trimBuffer.floatChannelData![0][0]-0.3)<0.001,"trim starts at the chosen source offset and applies the selected gain")
// W10: clip gain above unity (+12 dB), gain automation (linear in dB), phrase-hold ducking and the master
// soft-clip guard, the same semantics as studio/mix-controls.ts and service/render-mix.ts.
func constant(_ name:String,_ value:Float,seconds:Int = 2) throws {
 let file = try AVAudioFile(forWriting:scratch.appendingPathComponent(name),settings:rampFormat.settings)
 let buffer = AVAudioPCMBuffer(pcmFormat:rampFormat,frameCapacity:AVAudioFrameCount(44100*seconds))!
 buffer.frameLength = AVAudioFrameCount(44100*seconds)
 for c in 0..<2 { for i in 0..<44100*seconds { buffer.floatChannelData![c][i] = value } }
 try file.write(from:buffer)
}
func sample(_ result:[String:Any],_ at:Double) throws -> Float {
 let file = try AVAudioFile(forReading:engine.resolve(result["src"] as! String))
 file.framePosition = Int64((at*44100).rounded())
 let one = AVAudioPCMBuffer(pcmFormat:file.processingFormat,frameCapacity:1)!
 try file.read(into:one,frameCount:1)
 return one.floatChannelData![0][0]
}
func maximum(_ result:[String:Any]) throws -> Float {
 let file = try AVAudioFile(forReading:engine.resolve(result["src"] as! String))
 let block = AVAudioPCMBuffer(pcmFormat:file.processingFormat,frameCapacity:4096)!
 var top: Float = 0
 while file.framePosition < file.length { try file.read(into:block); for c in 0..<2 { for i in 0..<Int(block.frameLength) { top = max(top,abs(block.floatChannelData![c][i])) } } }
 return top
}
try constant("dc-quarter.wav",0.25); try constant("dc-half.wav",0.5)
let boosted = try engine.render(["duration":1.0,"clips":[["src":"app:/data/dc-quarter.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.9952623149688795]]])
let boostedLevel = try sample(boosted,0.5)
check(abs(boostedLevel-0.4988)<0.001 && boosted["clipped"] as! Int == 0 && boosted["limited"] as! Int == 0,"a +6 dB clip gain renders twice as loud without clipping")
let hot = try engine.render(["duration":1.0,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":3.9810717055349722]]])
let hotTop = try maximum(hot)
check(hot["clipped"] as! Int > 0 && hot["limited"] as! Int > 0 && hotTop < 1 && hotTop > 0.95,"a +12 dB boost past full scale is softened below full scale by the master guard")
do { _ = try engine.render(["duration":1.0,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":4.5]]]); fatalError("accepted a gain above +12 dB") } catch { print("PASS clip gain above +12 dB is refused") }
let envelopeSpec: [String:Any] = ["duration":2.0,"clips":[["id":"bed","src":"app:/data/dc-quarter.wav","start":0.0,"sourceStart":0.0,"sourceEnd":2.0,"gain":1.0,"mix":["fadeIn":0.0,"fadeOut":0.0,"span":2.0,"offset":0.0,"automation":[["at":0.25,"gainDb":6.0,"ramp":0.5],["at":1.0,"gainDb":-6.0,"ramp":0.0],["at":1.5,"gainDb":0.0,"ramp":0.4]]]]]]
let envelope = try engine.render(envelopeSpec)
let expectedLevel: [(Double,Float)] = [(0.1,0.25),(0.5,0.25*Float(pow(10,3.0/20))),(0.85,0.25*Float(pow(10,6.0/20))),(1.2,0.25*Float(pow(10,-6.0/20))),(1.7,0.25*Float(pow(10,-3.0/20))),(1.95,0.25)]
check(try expectedLevel.allSatisfy { abs(try sample(envelope,$0.0)-$0.1) < 0.001 },"clip gain automation ramps linearly in dB, holds, steps and returns")
let envelopeStream = try StudioAudioEngine.Mix(engine:engine,spec:envelopeSpec)
let envelopeFile = try AVAudioFile(forReading:engine.resolve(envelope["src"] as! String))
let envelopeExpected = AVAudioPCMBuffer(pcmFormat:envelopeFile.processingFormat,frameCapacity:1000)!
var envelopeAt: Int64 = 0, envelopeWorst: Float = 0
while envelopeAt < envelopeStream.frames {
 let count = Int(min(1000,envelopeStream.frames-envelopeAt))
 let block = try envelopeStream.fill(at:envelopeAt,count:count)
 try envelopeFile.read(into:envelopeExpected,frameCount:AVAudioFrameCount(count))
 for i in 0..<count { envelopeWorst = max(envelopeWorst,abs(block.floatChannelData![0][i]-envelopeExpected.floatChannelData![0][i])) }
 envelopeAt += Int64(count)
}
check(envelopeWorst < 0.00004,"streamed automation matches the rendered envelope across odd block boundaries")
do { _ = try engine.render(["duration":1.0,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0,"mix":["fadeIn":0.0,"fadeOut":0.0,"span":1.0,"offset":0.0,"automation":[["at":0.5,"gainDb":0.0,"ramp":0.0],["at":0.25,"gainDb":0.0,"ramp":0.0]]]]]]); fatalError("accepted unordered automation") } catch { print("PASS unordered automation is refused") }
func ducked(hold:Double) throws -> [String:Any] {
 try engine.render(["duration":2.0,"origin":0.0,"speech":[["start":0.2,"end":0.6],["start":1.0,"end":1.4]],"clips":[["id":"bed","src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":2.0,"gain":1.0,"mix":["fadeIn":0.0,"fadeOut":0.0,"span":2.0,"offset":0.0,"duck":["floor":0.2,"attack":0.1,"release":0.1,"hold":hold]]]]])
}
let pumping = try ducked(hold:0), held = try ducked(hold:0.5), short = try ducked(hold:0.3)
let pumpingGap = try sample(pumping,0.8), heldGap = try sample(held,0.8), shortGap = try sample(short,0.8), heldAfter = try sample(held,1.7), heldBefore = try sample(held,0.05)
check(abs(pumpingGap-0.5)<0.001 && abs(heldGap-0.1)<0.001,"phrase hold keeps a bed ducked through a speech gap shorter than hold")
check(abs(shortGap-0.5)<0.001 && abs(heldAfter-0.5)<0.001 && abs(heldBefore-0.5)<0.001,"a gap at least hold long releases, and the bed recovers after the last phrase")
// R3a: a duck edit on placed music (`{kind: "duck", lane: "Music", hold: 2, attack: 0.3, release: 1}`) is
// project data. studio/tests/duck-edit.test.ts writes the edited plan and the app kernel's levels; the native
// kernel must render the same levels (no pumping in the 0.75 s pauses).
do {
 try constant("dc-duck.wav",0.5,seconds:8)
 let fixture = try JSONSerialization.jsonObject(with:Data(contentsOf:root.appendingPathComponent("tools/audio-test/duck-op-plan.json"))) as! [String:Any]
 let rendered = try engine.render(fixture["plan"] as! [String:Any])
 var worst:Float = 0
 for point in fixture["expected"] as! [[String:Any]] {
  worst = max(worst,abs(try sample(rendered,point["at"] as! Double)-Float(point["level"] as! Double)))
 }
 check(worst < 0.001,"a duck edit (hold 2, attack 0.3, release 1) renders natively exactly as the app kernel: no pump in 0.75 s pauses")
 check(abs(try sample(rendered,1.375)-0.1)<0.001,"the edited bed stays at its floor halfway through a 0.75 s pause")
}

// Round 5: the default duck (floor 0.25, attack 0.3, release 1.5, hold 2; eased) holds a bed through 0.3–1.5 s
// pauses and releases it in a 3 s gap and in a [GAP] scene break (an open voice region). studio/tests/duck-edit.test.ts
// writes the plan and the app kernel's levels; the native kernel must render the same levels.
do {
 let fixture = try JSONSerialization.jsonObject(with:Data(contentsOf:root.appendingPathComponent("tools/audio-test/duck-r5-plan.json"))) as! [String:Any]
 let plan = fixture["plan"] as! [String:Any]
 try constant("dc-duck-r5.wav",0.5,seconds:Int((plan["duration"] as! Double).rounded(.up))+1)
 let rendered = try engine.render(plan)
 var worst:Float = 0
 for point in fixture["expected"] as! [[String:Any]] {
  worst = max(worst,abs(try sample(rendered,point["at"] as! Double)-Float(point["level"] as! Double)))
 }
 check(worst < 0.001,"the default duck renders natively exactly as the app kernel: held in 0.3-1.5 s pauses, released in a 3 s gap and a [GAP] scene break")
 do { _ = try engine.render(["duration":1.0,"speech":[["start":0.1,"end":0.5,"open":"yes"]],"clips":[]]); fatalError("accepted a non-boolean open voice region") } catch { print("PASS a voice region whose open flag is not a boolean is refused") }
}

// R4a: a crossfade edit operation on placed music under a -6 dB master gain. studio/tests/r4a-mix.test.ts writes
// the edited plan and the app kernel's levels; the native kernel must render the same levels.
do {
 try constant("dc-r4a-bed.wav",0.5,seconds:10); try constant("dc-r4a-other.wav",0.25,seconds:10)
 let fixture = try JSONSerialization.jsonObject(with:Data(contentsOf:root.appendingPathComponent("tools/audio-test/r4a-mix-plan.json"))) as! [String:Any]
 let rendered = try engine.render(fixture["plan"] as! [String:Any])
 var worst:Float = 0
 for point in fixture["expected"] as! [[String:Any]] {
  worst = max(worst,abs(try sample(rendered,point["at"] as! Double)-Float(point["level"] as! Double)))
 }
 check(worst < 0.001 && rendered["limited"] as! Int == 0,"a crossfade edit under a -6 dB master renders natively exactly as the app kernel")
 let quieter = try engine.render(["duration":1.0,"master":0.5011872336272722,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0]]])
 check(abs(try sample(quieter,0.5)-0.2506)<0.001,"a -6 dB master gain halves the summed mix")
 let loud = try engine.render(["duration":1.0,"master":3.9810717055349722,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0]]])
 let loudTop = try maximum(loud)
 check(loud["clipped"] as! Int > 0 && loud["limited"] as! Int > 0 && loudTop <= 1 && loudTop > 0.95,"a +12 dB master gain applies before the soft-clip guard")
 do { _ = try engine.render(["duration":1.0,"master":5.0,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0]]]); fatalError("accepted a master gain above +12 dB") } catch { print("PASS a master gain above +12 dB is refused") }
}

// Round 3: equal-power fade curves (bed crossfades) and loop-seam splices, the same closed-form values as
// studio/mix-controls.ts mixGain and service/render-mix.ts (service/mix-crossfade.test.ts).
func wave(_ name:String,hz:Float,amplitude:Float,seconds:Int) throws {
 let file = try AVAudioFile(forWriting:scratch.appendingPathComponent(name),settings:rampFormat.settings)
 let frames = 44100*seconds, buffer = AVAudioPCMBuffer(pcmFormat:rampFormat,frameCapacity:AVAudioFrameCount(frames))!
 buffer.frameLength = AVAudioFrameCount(frames)
 for c in 0..<2 { for i in 0..<frames { buffer.floatChannelData![c][i] = amplitude*sin(2*Float.pi*hz*Float(i)/44100) } }
 try file.write(from:buffer)
}
func samples(_ result:[String:Any]) throws -> [Float] {
 let file = try AVAudioFile(forReading:engine.resolve(result["src"] as! String))
 let all = AVAudioPCMBuffer(pcmFormat:file.processingFormat,frameCapacity:AVAudioFrameCount(file.length))!
 try file.read(into:all)
 return Array(UnsafeBufferPointer(start:all.floatChannelData![0],count:Int(all.frameLength)))
}
/// RMS over 4410 frames (100 ms: whole cycles of 220, 440 and 660 Hz) centred on `at` seconds.
func rms(_ x:[Float],_ at:Double) -> Float { let first=Int((at*44100).rounded())-2205; var sum: Float=0; for i in first..<first+4410 { sum+=x[i]*x[i] }; return sqrt(sum/4410) }
let halfPi = Double.pi/2
try constant("dc-long.wav",0.5,seconds:2)
let curved = try engine.render(["duration":2.0,"clips":[["id":"c","src":"app:/data/dc-long.wav","start":0.0,"sourceStart":0.0,"sourceEnd":2.0,"gain":1.0,"mix":["fadeIn":0.5,"fadeOut":1.0,"span":2.0,"offset":0.0,"curveIn":"equal-power","curveOut":"equal-power"]]]])
check(try [0.125,0.25,0.375,1.25,1.5,1.75].allSatisfy { t in
 let x = t<0.5 ? t/0.5 : (2-t)/1
 return abs(try sample(curved,t)-Float(0.5*sin(x*halfPi))) < 0.0002
},"equal-power fades follow sin(x·π/2) on the native kernel (the mix-controls golden values)")
try wave("tone-440.wav",hz:440,amplitude:0.4,seconds:3); try wave("tone-660.wav",hz:660,amplitude:0.4,seconds:2)
func crossfadeSpec(_ curve:Bool) -> [String:Any] {
 var outMix: [String:Any] = ["fadeIn":0.0,"fadeOut":1.0,"span":2.0,"offset":0.0], inMix: [String:Any] = ["fadeIn":1.0,"fadeOut":0.0,"span":2.0,"offset":0.0]
 if curve { outMix["curveOut"]="equal-power"; inMix["curveIn"]="equal-power" }
 return ["duration":3.0,"clips":[["id":"a","src":"app:/data/tone-440.wav","start":0.0,"sourceStart":0.0,"sourceEnd":2.0,"gain":1.0,"mix":outMix],["id":"b","src":"app:/data/tone-660.wav","start":1.0,"sourceStart":0.0,"sourceEnd":2.0,"gain":1.0,"mix":inMix]]]
}
let powerFade = try samples(engine.render(crossfadeSpec(true))), linearFade = try samples(engine.render(crossfadeSpec(false)))
let steadyLevel = rms(powerFade,0.5)
var crossfadeWorst: Float = 0
for step in 0..<50 { crossfadeWorst = max(crossfadeWorst,abs(20*log10(rms(powerFade,1.01+Double(step)*0.02)/steadyLevel))) }
check(abs(steadyLevel-0.4/Float(2).squareRoot())<0.001 && crossfadeWorst<0.25,"an equal-power crossfade of two uncorrelated beds keeps RMS constant (within 0.25 dB)")
check(20*log10(rms(linearFade,1.5)/steadyLevel) < -2.8,"the same crossfade with linear fades dips 3 dB at its midpoint")
// A 440 Hz tone looped over its 0.5–2.3 s region with 0.5 s equal-power loop seams (episode-project pieces).
let pieces: [(Double,Double,Double,Double,Double)] = [(0,1.8,0.5,0,0.5),(1.3,3.1,0.5,0.5,0.5),(2.6,4.4,0.5,0.5,0.5),(3.9,5,0.5,0.5,0)]
func loopSpec(_ spliced:Bool) -> [String:Any] {
 ["duration":5.0,"clips":pieces.enumerated().map { (i,p) -> [String:Any] in
  var mix: [String:Any] = ["fadeIn":0.0,"fadeOut":0.0,"span":5.0,"offset":p.0]
  if spliced { mix["splice"] = ["from":p.0,"to":p.1,"in":p.3,"out":p.4] }
  return ["id":"l\(i)","src":"app:/data/tone-440.wav","start":p.0,"sourceStart":p.2,"sourceEnd":p.2+p.1-p.0,"gain":1.0,"mix":mix]
 }]
}
let loopResult = try engine.render(loopSpec(true)), looped = try samples(loopResult)
let steadyStep = Float(0.4*2*Double.pi*440/44100)
var seamStep: Float = 0
for seam in [1.3,2.6,3.9] { for i in Int(((seam-0.05)*44100).rounded())..<Int(((seam+0.55)*44100).rounded()) { seamStep = max(seamStep,abs(looped[i]-looped[i-1])) } }
check(seamStep < steadyStep*1.5 && abs(rms(looped,1.0)-0.4/Float(2).squareRoot())<0.002,"loop seams splice with equal-power fades and no sample step above the tone's own (click-free)")
let loopStream = try StudioAudioEngine.Mix(engine:engine,spec:loopSpec(true))
var loopAt: Int64 = 0, loopWorst: Float = 0
while loopAt < loopStream.frames {
 let count = Int(min(997,loopStream.frames-loopAt))
 let block = try loopStream.fill(at:loopAt,count:count)
 for i in 0..<count { loopWorst = max(loopWorst,abs(block.floatChannelData![0][i]-looped[Int(loopAt)+i])) }
 loopAt += Int64(count)
}
check(loopWorst < 0.00004,"streamed loop seams match the rendered mix across odd block boundaries")
do { _ = try engine.render(["duration":1.0,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0,"mix":["fadeIn":0.0,"fadeOut":0.0,"span":1.0,"offset":0.0,"splice":["from":0.0,"to":1.0,"in":0.75,"out":0.5]]]]]); fatalError("accepted an oversized loop seam") } catch { print("PASS a loop seam longer than its piece is refused") }
do { _ = try engine.render(["duration":1.0,"clips":[["src":"app:/data/dc-half.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0,"mix":["fadeIn":0.5,"fadeOut":0.0,"span":1.0,"offset":0.0,"curveIn":"s-curve"]]]]); fatalError("accepted an unknown fade curve") } catch { print("PASS an unknown fade curve is refused") }

if CommandLine.arguments.contains("--long") {
 var clips: [[String:Any]] = []
 for i in 0..<600 {
  let start = Double(i)*6-(i>0 && i%37 == 0 ? 0.25 : 0)
  let length = i == 599 ? 6 : i%29 == 0 ? 0.08 : i%37 == 0 ? 6.5 : 5.5
  clips.append(["id":String(i+1),"src":"assets/trial.wav","start":start,"sourceStart":0.0,"sourceEnd":length,"gain":0.75])
 }
 let started = Date()
 let long = try engine.render(["duration":3600.0,"clips":clips])
 check(long["frames"] as! Int64 == 158760000,"60 minute session renders all 158,760,000 frames with bounded buffers")
 print(String(format:"LONG_RENDER %.2f seconds; %d clips",Date().timeIntervalSince(started),clips.count))
 // This synthetic benchmark's 635 MB output is disposable.
 let url = try engine.resolve(long["src"] as! String)
 try FileManager.default.removeItem(at:url)
 try FileManager.default.removeItem(at:url.deletingPathExtension().appendingPathExtension("json"))
}

// The exact kernel used by the live producer must match rendered PCM, including
// overlaps, trims, fades, silence and hard clipping at arbitrary block boundaries.
let streaming = try StudioAudioEngine.Mix(engine:engine,spec:spec(1))
let reference = try AVAudioFile(forReading:engine.resolve(result["src"] as! String))
let expected = AVAudioPCMBuffer(pcmFormat:reference.processingFormat,frameCapacity:1024)!
var compared:Int64 = 0, worst:Float = 0
while compared < streaming.frames {
 let count = Int(min(1024,streaming.frames-compared))
 let block = try streaming.fill(at:compared,count:count)
 try reference.read(into:expected,frameCount:AVAudioFrameCount(count))
 for c in 0..<2 { for i in 0..<count { worst = max(worst,abs(block.floatChannelData![c][i]-expected.floatChannelData![c][i])) } }
 compared += Int64(count)
}
check(worst < 0.00004,"streamed PCM and WAV export agree within 16-bit quantization")
let ramped = try StudioAudioEngine.Mix(engine:engine,spec:spec(1))
try ramped.gain("0",0,engine:engine)
let rampDown = try ramped.fill(at:4410,count:1024,smoothing:true)
check(abs(rampDown.floatChannelData![0][700])<0.00001,"live gain reaches silence within 256 frames without changing timing")
check(ramped.clips[0].gain == 0,"a live gain gesture changes mixer parameters rather than rebuilding sources")
let ring = StudioAudioRing(); ring.reset(limit:1 << 20)
let playbackBlock = AVAudioPCMBuffer(pcmFormat:engine.format,frameCapacity:1024)!
playbackBlock.frameLength = 1024
var ringOK = true
for chunk in 0..<12 {
 for c in 0..<2 { for i in 0..<1024 { playbackBlock.floatChannelData![c][i] = Float(chunk*1024+i+c) } }
 ring.append(playbackBlock)
 let output = AVAudioPCMBuffer(pcmFormat:engine.format,frameCapacity:1024)!
 output.frameLength = 1024
 _ = ring.consume(1024,into:output.mutableAudioBufferList)
 for c in 0..<2 { for i in 0..<1024 { if output.floatChannelData![c][i] != Float(chunk*1024+i+c) { ringOK = false } } }
}
check(ringOK && ring.read == 12288 && ring.written == 12288,"bounded PCM ring preserves stereo samples through wraparound")
ring.reset(limit:2048)
_ = ring.consume(1024,into:playbackBlock.mutableAudioBufferList)
check(ring.underruns == 1 && ring.read == 0,"buffer starvation emits silence and reports an underrun without skipping unheard audio")
ring.reset(limit:1500); ring.append(playbackBlock); ring.append(playbackBlock)
check(ring.consume(1024,into:playbackBlock.mutableAudioBufferList) == 1024 && ring.consume(1024,into:playbackBlock.mutableAudioBufferList) == 476 && ring.underruns == 0,"the device never reads past the limit, and reaching it is not an underrun")
let segment = ring.written; ring.setLimit(segment)
for c in 0..<2 { for i in 0..<1024 { playbackBlock.floatChannelData![c][i] = Float(7000+i) } }
ring.append(playbackBlock)
ring.publish(start:segment,limit:segment+100)
let afterSeek = AVAudioPCMBuffer(pcmFormat:engine.format,frameCapacity:1024)!; afterSeek.frameLength = 1024
check(ring.consume(1024,into:afterSeek.mutableAudioBufferList) == 100 && afterSeek.floatChannelData![0][0] == 7000 && ring.read == segment+100,"a seek's new segment replaces queued audio at the next callback")

if CommandLine.arguments.contains("--playback") {
 let live = StudioLiveAudio(storage:engine)
 func command(_ request:[String:Any]) -> [String:Any] { live.queue.sync { live.command(request) } }
 var config = spec(0.1)
 var entries = config["clips"] as! [[String:Any]]
 entries[0]["id"] = "a"; entries[0]["gain"] = 0.1; entries[1]["id"] = "b"; config["clips"] = entries
 let ready = command(["command":"configure","source":"test","spec":config])
 check(ready["ok"] as? Bool == true,"native live session prepares without rendering a whole-episode WAV")
 let started = command(["command":"transport","source":"test","paused":false,"seek":1.0,"at":0.0])
 check(started["playing"] as? Bool == true,"native audio device starts the streaming graph")
 Thread.sleep(forTimeInterval:0.20)
 let before = command(["command":"status","source":"test"])
 _ = command(["command":"gain","source":"test","id":"a","gain":0.0])
 entries[0]["gain"] = 0.0; entries[1]["gain"] = 0.0; config["clips"] = entries
 let muted = command(["command":"configure","source":"test","spec":config])
 Thread.sleep(forTimeInterval:0.20)
 let after = command(["command":"status","source":"test"])
 check(after["playing"] as? Bool == true && (after["at"] as! Double) > (before["at"] as! Double)+0.1,"playhead keeps advancing through live gain and mute changes")
 check(muted["generation"] as? Int == ready["generation"] as? Int,"gain and mute changes keep the existing playback graph and files")
 let rejected = command(["command":"gain","source":"test","id":"a","gain":5.0])
 check(rejected["ok"] as? Bool == false,"invalid live controls are refused")
 Thread.sleep(forTimeInterval:0.10)
 let recovered = command(["command":"status","source":"test"])
 check(recovered["ok"] as? Bool == true && recovered["playing"] as? Bool == true,"a refused control does not poison or stop playback")
 _ = command(["command":"transport","source":"test","paused":true,"seek":1.0,"at":0.0])
 let paused = command(["command":"status","source":"test"])
 Thread.sleep(forTimeInterval:0.10)
 let held = command(["command":"status","source":"test"])
 check(paused["at"] as? Double == held["at"] as? Double,"pause holds the consumed sample position")
 _ = command(["command":"transport","source":"test","paused":false,"seek":2.0,"at":0.0,"end":0.251])
 Thread.sleep(forTimeInterval:0.35)
 let boundary = command(["command":"status","source":"test"])
 check(boundary["playing"] as? Bool == false && abs((boundary["at"] as! Double)-0.251)<1/44100,"range audition stops at its exact sample end without waiting for a UI timer")
 _ = command(["command":"configure","source":"test","spec":config,"revision":3])
 _ = command(["command":"gain","source":"test","id":"a","gain":1.0,"revision":2])
 _ = command(["command":"transport","source":"test","paused":false,"seek":3.0,"at":0.0,"end":1.5])
 Thread.sleep(forTimeInterval:0.15)
 let guarded = command(["command":"status","source":"test"])
 check(guarded["peak"] as? Double == 0,"a stale gain preview cannot override newer mute or solo decisions")
 _ = command(["command":"pause","source":"test"])

 var stressSpec = config
 stressSpec["duration"] = 5.0
 stressSpec["clips"] = (0..<5).map { i in ["id":String(i),"src":"app:/data/tone-a.wav","start":Double(i),"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1] as [String:Any] }
 _ = command(["command":"configure","source":"stress","spec":stressSpec])
 _ = command(["command":"play","source":"stress","at":0.0])
 let exportClips = (0..<300).map { i in ["src":"app:/data/tone-b.wav","start":Double(i),"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1] as [String:Any] }
 let concurrentExport = try engine.render(["duration":300.0,"clips":exportClips])
 Thread.sleep(forTimeInterval:0.15)
 let continuing = command(["command":"status","source":"stress"])
 check(continuing["playing"] as? Bool == true && (continuing["at"] as! Double) > 0.1 && continuing["underruns"] as? Int == 0,"a five-minute background render preserves advancing playback without underruns")
 _ = command(["command":"pause","source":"stress"])
 let disposableExport = try engine.resolve(concurrentExport["src"] as! String)
 try FileManager.default.removeItem(at:disposableExport)
 try FileManager.default.removeItem(at:disposableExport.deletingPathExtension().appendingPathExtension("json"))
 print("LIVE_METRICS \(after)")
}

var manyFiles: [[String:Any]] = []
for i in 0..<40 {
 let name = "source-\(i).wav"
 try FileManager.default.copyItem(at:scratch.appendingPathComponent("tone-a.wav"),to:scratch.appendingPathComponent(name))
 manyFiles.append(["id":String(i),"src":"app:/data/"+name,"start":Double(i),"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1])
}
let bounded = try StudioAudioEngine.Mix(engine:engine,spec:["duration":40.0,"clips":manyFiles])
for i in 0..<40 { _ = try bounded.fill(at:Int64(i)*44100,count:1024) }
check(bounded.openFileCount == 32,"long sessions cap the source file cache at 32 open recordings")

// Exercise concurrent first use from the live and export producer queues.
let concurrentData = scratch.appendingPathComponent("concurrent")
try FileManager.default.createDirectory(at:concurrentData,withIntermediateDirectories:true)
let concurrentEngine = StudioAudioEngine(data:concurrentData,assets:testAssets)
let failureLock = NSLock()
var normalizationFailures: [String] = []
DispatchQueue.concurrentPerform(iterations:12) { _ in
 do {
  let mix = try StudioAudioEngine.Mix(engine:concurrentEngine,spec:["duration":1.0,"clips":[["src":"assets/trial.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0]]])
  let readyFile = try AVAudioFile(forReading:concurrentEngine.normalized("assets/trial.wav"))
  if mix.frames != 44100 || readyFile.length != normalized.length { throw concurrentEngine.fail("Incomplete concurrent recording") }
  readyFile.framePosition = 1024
  let serial = AVAudioPCMBuffer(pcmFormat:readyFile.processingFormat,frameCapacity:1024)!
  try readyFile.read(into:serial,frameCount:1024)
  let actual = try mix.fill(at:1024,count:1024)
  for channel in 0..<2 { for frame in 0..<1024 {
   if abs(actual.floatChannelData![channel][frame]-serial.floatChannelData![channel][frame]) > 0.000001 { throw concurrentEngine.fail("Concurrent signal differs from the source") }
  } }
 } catch { failureLock.lock(); normalizationFailures.append(error.localizedDescription); failureLock.unlock() }
}
check(normalizationFailures.isEmpty,"simultaneous live/export first use reads one complete normalized recording")
let concurrentFile = try AVAudioFile(forReading:concurrentEngine.normalized("assets/trial.wav"))
check(concurrentFile.length == normalized.length,"concurrent normalization preserves every source frame")

let unprepared = StudioLiveAudio(storage:engine)
let safePark = unprepared.queue.sync { unprepared.command(["command":"pause","source":"not-prepared"]) }
check(safePark["ok"] as? Bool == true && safePark["playing"] as? Bool == false && safePark["ready"] as? Bool == false,"preview parking acknowledges an unprepared graph as silent")

// N4: one owner, exact parked return and stale native intent rejection.
do {
 let player = StudioLiveAudio(storage:engine)
 func send(_ r:[String:Any])->[String:Any] {player.queue.sync{player.command(r)}}
 var plan:[String:Any] = ["duration":1.0,"clips":[["id":"a","src":"app:/data/tone-a.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1]]]
 _ = send(["command":"configure","source":"rebuild","spec":plan,"ticket":1.0])
 let first = send(["command":"transport","source":"rebuild","paused":true,"seek":1.0,"at":0.375,"ticket":2.0])
 plan["duration"] = 2.0
 _ = send(["command":"configure","source":"rebuild","spec":plan,"ticket":3.0])
 let second = send(["command":"transport","source":"rebuild","paused":true,"seek":1.0,"at":0.0,"ticket":3.0])
 check(first["at"] as? Double == second["at"] as? Double,"same-owner paused rebuild preserves the sample with an unchanged seek counter")
 if CommandLine.arguments.contains("--playback") {
  _ = send(["command":"transport","source":"rebuild","paused":false,"seek":2.0,"at":0.2,"ticket":4.0])
  Thread.sleep(forTimeInterval:0.15)
  let before = send(["command":"status","source":"rebuild"])
  plan["duration"] = 2.5
  _ = send(["command":"configure","source":"rebuild","spec":plan,"ticket":5.0])
  let after = send(["command":"transport","source":"rebuild","paused":false,"seek":2.0,"at":0.2,"ticket":5.0])
  check(after["playing"] as? Bool == true && after["at"] as! Double >= before["at"] as! Double,"same-owner playing rebuild never jumps back to the stale seek target")
  _ = send(["command":"pause","source":"rebuild","ticket":6.0])
 }
}
do {
 let live=StudioLiveAudio(storage:engine)
 func command(_ r:[String:Any])->[String:Any] {live.queue.sync{live.command(r)}}
 var checks=0
 func check(_ value:Bool,_ label:String){if !value {fatalError(label)};checks+=1;print("PASS: "+label)}
 let episode:[String:Any]=["duration":1.0,"clips":[["id":"a","src":"assets/trial.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0]]]
 let candidate:[String:Any]=["duration":1.0,"clips":[["id":"a","src":"assets/maya-alternate.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":1.0]]]
 check(command(["command":"configure","source":"episode","spec":episode,"ticket":1.0])["ok"] as? Bool == true,"episode configures")
 let positioned=command(["command":"transport","source":"episode","paused":true,"seek":1.0,"at":0.12345,"ticket":2.0])
 let parked=command(["command":"pause","source":"preparing-target","ticket":3.0])
 check(parked["source"] as? String == "episode","park acknowledges the actual native owner")
 check(parked["at"] as? Double == positioned["at"] as? Double,"park retains the exact native sample")
 check(command(["command":"configure","source":"audition","spec":candidate,"ticket":4.0])["ok"] as? Bool == true,"candidate uses the same engine")
 let old=command(["command":"configure","source":"episode","spec":episode,"ticket":2.0])
 check(old["ok"] as? Bool == false && old["source"] as? String == "audition","stale preparation cannot steal the audition owner")
 check(command(["command":"transport","source":"episode","paused":false,"seek":2.0,"at":0.0,"ticket":2.0])["ok"] as? Bool == false,"stale Play cannot resume a previous owner")
 let paused=command(["command":"pause","source":"another-preparing-target","ticket":5.0])
 check(paused["ok"] as? Bool == true && paused["playing"] as? Bool == false,"fresh park intent always silences the current owner")
 _ = command(["command":"configure","source":"episode","spec":episode,"ticket":6.0])
 let restored=command(["command":"transport","source":"episode","paused":true,"seek":3.0,"at":parked["at"] as! Double,"ticket":7.0])
 check(restored["at"] as? Double == parked["at"] as? Double && restored["playing"] as? Bool == false,"return restores the exact parked sample paused")
 let late=command(["command":"configure","source":"audition","spec":candidate,"ticket":4.0])
 check(late["ok"] as? Bool == false && late["source"] as? String == "episode","a late candidate cannot steal the returned episode")
 check(command(["command":"status","source":"episode","ticket":1.0])["ok"] as? Bool == true,"old status reads do not claim playback ownership")
 print("\(checks) native ownership checks passed; no hardware playback was started")
}

if CommandLine.arguments.contains("--playback") {
 let owner = StudioLiveAudio(storage:engine)
 func send(_ request:[String:Any])->[String:Any] { owner.queue.sync { owner.command(request) } }
 let episode:[String:Any]=["duration":1.5,"clips":[["id":"a","src":"app:/data/tone-a.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1]]]
 let candidate:[String:Any]=["duration":1.0,"clips":[["id":"b","src":"assets/maya-alternate.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1]]]
 _ = send(["command":"configure","source":"episode","spec":episode,"ticket":100.0])
 _ = send(["command":"transport","source":"episode","paused":false,"seek":1.0,"at":0.2,"ticket":101.0])
 Thread.sleep(forTimeInterval:0.15)
 let park = send(["command":"pause","source":"episode","ticket":102.0])
 check(park["at"] as! Double > 0.25,"audition parks the actual consumed episode frame on the audio device")
 _ = send(["command":"configure","source":"candidate","spec":candidate,"ticket":103.0])
 _ = send(["command":"transport","source":"candidate","paused":false,"seek":2.0,"at":0.0,"ticket":104.0])
 Thread.sleep(forTimeInterval:0.15)
 let heard = send(["command":"status","source":"candidate","ticket":104.0])
 check(heard["playing"] as? Bool == true && heard["at"] as! Double > 0.05,"candidate playback advances on the same native owner")
 let stale = send(["command":"configure","source":"episode","spec":episode,"ticket":101.0])
 check(stale["ok"] as? Bool == false && stale["source"] as? String == "candidate" && stale["playing"] as? Bool == true,"a stale episode configuration cannot interrupt an audible audition")
 _ = send(["command":"configure","source":"episode","spec":episode,"ticket":105.0])
 let returned = send(["command":"transport","source":"episode","paused":true,"seek":3.0,"at":park["at"] as! Double,"ticket":106.0])
 check(returned["at"] as? Double == park["at"] as? Double && returned["playing"] as? Bool == false,"hardware audition returns to the exact parked episode sample paused")
 Thread.sleep(forTimeInterval:0.15)
 let held = send(["command":"status","source":"episode","ticket":106.0])
 check(held["at"] as? Double == park["at"] as? Double && held["playing"] as? Bool == false,"episode stays parked after an audition without implicit resume")
}

// System media commands (lock screen, Control Center, media keys): the
// mapping to absolute targets, and the app's repeat of a remote seek, which
// must be acknowledged without moving the audio.
do {
 let r = StudioRemoteIntent.resolve
 check(r("togglePlayPause",nil,false,3,10) == StudioRemoteIntent(play:true) && r("togglePlayPause",nil,true,3,10) == StudioRemoteIntent(play:false),"a media toggle names the state it leads to")
 check(r("play",nil,true,3,10) == StudioRemoteIntent(play:true) && r("pause",nil,false,3,10) == StudioRemoteIntent(play:false),"media play and pause are absolute")
 check(r("skipForward",5,false,3,10)?.seek == 8 && r("skipBackward",5,false,3,10)?.seek == 0 && r("skipForward",nil,false,7,10)?.seek == 10,"±5 s skips land on a clamped absolute position")
 check(r("skipBackward",nil,false,12,20)?.seek == 7,"a skip without an interval uses five seconds")
 check(r("position",4.25,false,0,10)?.seek == 4.25 && r("position",-1,false,0,10)?.seek == 0 && r("position",.nan,false,0,10) == nil,"the lock screen scrubber lands on its clamped position")
 check(r("nextTrack",nil,false,0,10) == nil,"commands the player does not offer are refused")
 let player = StudioLiveAudio(storage:engine)
 func send(_ q:[String:Any])->[String:Any] { player.queue.sync { player.command(q) } }
 func remote(_ name:String,_ value:Double?=nil)->[String:Any]? { player.queue.sync { player.remote(name,value:value)?.snapshot } }
 check(remote("play") == nil,"a media command before any episode is prepared does nothing")
 let plan:[String:Any] = ["duration":1.5,"clips":[["id":"a","src":"app:/data/tone-a.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1]]]
 _ = send(["command":"configure","source":"episode","spec":plan,"ticket":1.0])
 _ = send(["command":"transport","source":"episode","paused":true,"seek":1.0,"at":0.25,"end":0.5,"ticket":2.0])
 check(player.queue.sync { player.moment() }.heard == false,"a freshly prepared episode has no heard moment for a Fix link to use")
 let skipped = remote("skipForward")!
 check(skipped["at"] as? Double == 1.5 && skipped["playing"] as? Bool == false,"a paused skip moves past a review range's end, clamps to the episode's and stays paused")
 check(remote("position",1.25)?["at"] as? Double == 1.25,"a paused scrub lands on its position")
 let repeated = send(["command":"transport","source":"episode","paused":true,"seek":2.0,"at":1.25,"end":1.5,"ticket":3.0])
 check(repeated["at"] as? Double == 1.25,"the app's repeat of a remote seek lands where the seek did")
 let later = send(["command":"transport","source":"episode","paused":true,"seek":3.0,"at":0.5,"end":1.5,"ticket":4.0])
 check(later["at"] as? Double == 0.5,"the app's own next seek still moves the playhead")
 _ = remote("position",0.25)
 _ = remote("position",0.75)
 let staleEcho = send(["command":"transport","source":"episode","paused":true,"seek":4.0,"at":0.25,"ticket":4.0,"acknowledgeMedia":true])
 check(staleEcho["at"] as? Double == 0.75,"acknowledging an earlier hardware skip keeps the latest position")
 let lastEcho = send(["command":"transport","source":"episode","paused":true,"seek":5.0,"at":0.75,"ticket":4.0,"acknowledgeMedia":true])
 check(lastEcho["at"] as? Double == 0.75,"the latest hardware skip is acknowledged without another seek")
 if CommandLine.arguments.contains("--playback") {
  let playing = remote("togglePlayPause")!
  check(playing["playing"] as? Bool == true,"a media toggle starts a paused episode on the audio device")
  check(player.queue.sync { player.moment() }.heard,"once played, the episode's position is a heard moment")
  _ = remote("position",1.0)
  Thread.sleep(forTimeInterval:0.15)
  let acknowledged = send(["command":"transport","source":"episode","paused":false,"seek":4.0,"at":1.0,"end":1.5,"ticket":5.0])
  check(acknowledged["playing"] as? Bool == true && (acknowledged["at"] as! Double) > 1.1,"the app's repeat of a remote seek during playback does not jump the audio back")
  let paused = remote("pause")!
  Thread.sleep(forTimeInterval:0.1)
  check(paused["playing"] as? Bool == false && send(["command":"status","source":"episode","ticket":5.0])["at"] as? Double == paused["at"] as? Double,"a media pause holds the consumed sample")
 }
}

// Rebuilding an arrangement (a switched take, an edit) reuses what the last one learned:
// recording lengths by path, size and date, and the files both arrangements read.
do {
 let lengthFile = scratch.appendingPathComponent("length-probe.wav")
 try FileManager.default.copyItem(at:scratch.appendingPathComponent("tone-a.wav"),to:lengthFile)
 check(try engine.frameLength(lengthFile) == 44100,"a recording's length is read once")
 try FileManager.default.removeItem(at:lengthFile)
 do {
  let longer = try AVAudioFile(forWriting:lengthFile,settings:engine.format.settings)
  let block = AVAudioPCMBuffer(pcmFormat:engine.format,frameCapacity:50000)!; block.frameLength = 50000
  try longer.write(from:block)
 }
 check(try engine.frameLength(lengthFile) == 50000,"a replaced recording's length is read again")
 let first = try StudioAudioEngine.Mix(engine:engine,spec:spec(1))
 _ = try first.fill(at:22050,count:1024)
 let switched = try StudioAudioEngine.Mix(engine:engine,spec:spec(0.5),reusing:first)
 check(switched.openFileCount == first.openFileCount && switched.openFileCount > 0,"a rebuilt arrangement keeps the open recordings it shares with the last")
 let reference = try StudioAudioEngine.Mix(engine:engine,spec:spec(0.5)).fill(at:22050,count:1024)
 let reused = try switched.fill(at:22050,count:1024)
 var same = true
 for c in 0..<2 { for i in 0..<1024 where reference.floatChannelData![c][i] != reused.floatChannelData![c][i] { same = false } }
 check(same,"a rebuilt arrangement on shared files renders the same samples")
}

// Seeks, scrubs and take switches while playing keep the audio device running; a seek
// that lands on the end stops there, and only a new explicit Play replays.
if CommandLine.arguments.contains("--playback") {
 let player = StudioLiveAudio(storage:engine)
 func send(_ q:[String:Any])->[String:Any] { player.queue.sync { player.command(q) } }
 func remote(_ name:String,_ value:Double?=nil)->[String:Any]? { player.queue.sync { player.remote(name,value:value)?.snapshot } }
 func starts()->Int { player.queue.sync { player.deviceStarts } }
 var ticket = 10.0, seek = 1.0
 func fresh()->Double { ticket += 1; return ticket }
 func transport(_ paused:Bool,_ at:Double,newSeek:Bool,end:Double?=nil,repeatTicket:Bool=false)->[String:Any] {
  if newSeek { seek += 1 }
  var request:[String:Any] = ["command":"transport","source":"take","paused":paused,"seek":seek,"at":at,"ticket":repeatTicket ? ticket : fresh()]
  if let end { request["end"] = end }
  return send(request)
 }
 func status()->[String:Any] { send(["command":"status","source":"take","ticket":ticket]) }
 func at(_ r:[String:Any])->Double { r["at"] as! Double }
 func playing(_ r:[String:Any])->Bool { r["playing"] as? Bool == true }
 var take:[String:Any] = ["duration":3.0,"clips":[
  ["id":"a","src":"app:/data/tone-a.wav","start":0.0,"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1],
  ["id":"b","src":"app:/data/tone-a.wav","start":1.5,"sourceStart":0.0,"sourceEnd":1.0,"gain":0.1]]]
 _ = send(["command":"configure","source":"take","spec":take,"ticket":fresh()])
 _ = transport(false,0,newSeek:true)
 Thread.sleep(forTimeInterval:0.1)
 let device = starts()
 var clock = Date()
 let sought = transport(false,2.0,newSeek:true)
 let seekTime = Date().timeIntervalSince(clock)
 check(at(sought) == 2.0 && playing(sought) && starts() == device,"a seek while playing answers at its exact target without restarting the audio device")
 Thread.sleep(forTimeInterval:0.1)
 let continued = status()
 check(playing(continued) && at(continued) > 2.01 && at(continued) < 2.4 && continued["underruns"] as? Int == 0,"after a seek, playback continues from the target without starving")
 for i in 0..<40 { _ = transport(false,0.5+Double(i)*0.01,newSeek:true) }
 let scrubbed = status()
 check(playing(scrubbed) && at(scrubbed) >= 0.89 && at(scrubbed) < 0.95 && starts() == device,"a burst of scrub seeks lands on the last one on the running device")
 Thread.sleep(forTimeInterval:0.1)
 check(at(status()) > 0.92,"playback advances after a scrub burst")

 // A switched take (the same owner's arrangement changes) continues where it was.
 let before = status()
 var clips = take["clips"] as! [[String:Any]]
 clips[1]["src"] = "app:/data/tone-b.wav"; take["clips"] = clips
 clock = Date()
 let switched = send(["command":"configure","source":"take","spec":take,"ticket":fresh()])
 let switchTime = Date().timeIntervalSince(clock)
 check(playing(switched) && at(switched) >= at(before) && at(switched) < at(before)+0.2 && starts() == device,"a take switch while playing continues from the frame reached, on the running device")
 _ = transport(false,0,newSeek:false,repeatTicket:true)
 Thread.sleep(forTimeInterval:0.1)
 check(playing(status()) && at(status()) > at(switched),"the app's transport after a take switch keeps playing")

 // Lowering a range end while playing stops at it exactly, with audio queued past it.
 _ = transport(false,0.1,newSeek:true)
 Thread.sleep(forTimeInterval:0.05)
 _ = transport(false,0.1,newSeek:false,end:0.3)
 Thread.sleep(forTimeInterval:0.35)
 let ranged = status()
 check(!playing(ranged) && at(ranged) == Double(Int64((0.3*44100).rounded()))/44100,"a range end set while playing stops at its exact sample")
 _ = transport(true,0.5,newSeek:true)
 let shortened = transport(true,0.5,newSeek:false,end:0.51)
 check(shortened["buffered"] as? Double == 0.01,"queued samples beyond a shortened range do not count as playable audio")
 let movedRange = transport(true,1.25,newSeek:true,end:1.26)
 check(at(movedRange) == 1.25 && movedRange["buffered"] as? Double == 0.01,"moving both endpoints replaces the previous range")

 // Seeking to the end while playing stops there.
 _ = transport(false,1.0,newSeek:true)
 let ended = transport(false,3.0,newSeek:true)
 Thread.sleep(forTimeInterval:0.15)
 check(!playing(ended) && at(ended) == 3.0 && !playing(status()) && at(status()) == 3.0,"a seek to the end while playing stops at the end instead of wrapping")
 let replay = transport(false,3.0,newSeek:false)
 check(playing(replay) && at(replay) < 0.05,"an explicit Play from the end replays from the start")

 // +5 s on a short take while playing stops at its end; the app's repeat cannot restart it.
 _ = transport(false,2.5,newSeek:true)
 let skipped = remote("skipForward")!
 check(!playing(skipped) && at(skipped) == 3.0,"a +5 s skip past a short take's end while playing stops at the end")
 let echoed = transport(false,3.0,newSeek:true)
 check(!playing(echoed) && at(echoed) == 3.0,"the app's repeat of that skip does not wrap to the start")
 let duplicate = transport(false,3.0,newSeek:false,repeatTicket:true)
 check(!playing(duplicate) && at(duplicate) == 3.0,"a duplicate control at the end does not restart")
 check(remote("skipForward").map { !playing($0) && at($0) == 3.0 } == true,"another skip at the end stays at the end")
 let again = transport(false,3.0,newSeek:false)
 check(playing(again) && at(again) < 0.05,"an explicit Play after the skip replays from the start")

 // Natural end, then the same control again (same ticket): no restart. A new Play replays.
 _ = transport(false,2.85,newSeek:true)
 Thread.sleep(forTimeInterval:0.3)
 let natural = status()
 check(!playing(natural) && at(natural) == 3.0,"playback stops at the episode's end")
 let resent = transport(false,2.85,newSeek:false,repeatTicket:true)
 check(!playing(resent) && at(resent) == 3.0,"a repeated Play with the same ticket does not restart an ended episode")
 let explicit = transport(false,2.85,newSeek:false)
 check(playing(explicit) && at(explicit) < 0.05,"a new Play replays an ended episode")

 // Paused at the end (a paused scrub), Play replays; a media play does too.
 _ = transport(true,3.0,newSeek:true)
 let resumed = transport(false,3.0,newSeek:false)
 check(playing(resumed) && at(resumed) < 0.05,"Play from a paused end replays")
 _ = transport(true,3.0,newSeek:true)
 let media = remote("play")!
 check(playing(media) && at(media) < 0.05,"a media play from the end replays")
 _ = send(["command":"pause","source":"take","ticket":fresh()])
 print(String(format:"SEEK_METRICS seek %.1f ms, take switch %.1f ms, device starts %d",seekTime*1000,switchTime*1000,starts()))
}
