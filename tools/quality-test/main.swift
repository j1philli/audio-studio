import Foundation
import AVFoundation
let root=FileManager.default.temporaryDirectory.appendingPathComponent("quality-signal-"+UUID().uuidString)
try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true);defer { try? FileManager.default.removeItem(at:root) }
let rate=44100.0,format=AVAudioFormat(standardFormatWithSampleRate:rate,channels:2)!,tone=root.appendingPathComponent("tone.wav"),buffer=AVAudioPCMBuffer(pcmFormat:format,frameCapacity:44100)!
buffer.frameLength=44100;for frame in 0..<44100 { let value=Float(0.7*sin(2*Double.pi*440*Double(frame)/rate));for channel in 0..<2 { buffer.floatChannelData![channel][frame]=value } }
do { let output=try AVAudioFile(forWriting:tone,settings:[AVFormatIDKey:kAudioFormatLinearPCM,AVSampleRateKey:rate,AVNumberOfChannelsKey:2,AVLinearPCMBitDepthKey:16]);try output.write(from:buffer) }
let engine=StudioAudioEngine(data:root,assets:root),quality=StudioAudioQuality(engine:engine)
func clip(_ id:String,_ start:Double,_ gain:Double)->[String:Any] { ["id":id,"src":"app:/data/tone.wav","start":start,"sourceStart":0.0,"sourceEnd":1.0,"gain":gain] }
let spec:[String:Any]=["duration":2.5,"clips":[clip("a",0,0.5),clip("b",1.5,1),clip("c",1.5,1)]]
var updates:[Double]=[]
let report=try quality.measure(spec,silenceDBFS:-50,minimumSilence:0.3,progress:{updates.append($0)})
func check(_ value:Bool,_ reason:String){if !value { fatalError(reason) }}
check(updates.first==0&&updates.last==1&&updates.count<=102,"Progress must be bounded and reach the last frame")
check(zip(updates,updates.dropFirst()).allSatisfy{$0 <= $1},"Progress must be monotonic")
check((report["samplePeak"] as! Double)>1.39,"Did not measure the unclamped overlap")
check((report["clippedSamples"] as! Int)>0,"Clipping missing")
let silences=report["silenceWindows"] as! [[String:Double]];check(silences.count==1,"Wrong silence count");check(abs(silences[0]["start"]!-1)<0.11&&abs(silences[0]["end"]!-1.5)<0.11,"Wrong silence interval")
let intervals=report["clippingWindows"] as! [[String:Double]];check(intervals.count==1&&intervals[0]["start"]!<1.6,"Wrong overload window")
check((report["rmsDBFS"] as! Double).isFinite,"Non-finite level")
let silent=try quality.measure(["duration":1.0,"clips":[]],minimumSilence:0.1);check((silent["rmsDBFS"] as! Double)==(-160),"Silent level is not safely serializable");check((silent["silenceWindows"] as! [[String:Double]]).count==1,"Silent mix missing")
var cancellation=false;do { _=try quality.measure(spec,cancelled:{true}) }catch{cancellation=true};check(cancellation,"Cancelled check completed")
print("Native quality prototype: unclamped peak, clipping windows, audible RMS, silence, JSON-safe silence and cancellation passed")
