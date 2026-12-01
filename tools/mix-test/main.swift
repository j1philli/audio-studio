import Foundation
import AVFoundation
let root=FileManager.default.temporaryDirectory.appendingPathComponent("music-mix-"+UUID().uuidString);try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true);defer { try? FileManager.default.removeItem(at:root) }
let rate=44100.0,format=AVAudioFormat(standardFormatWithSampleRate:rate,channels:2)!,tone=root.appendingPathComponent("tone.wav"),buffer=AVAudioPCMBuffer(pcmFormat:format,frameCapacity:352800)!
buffer.frameLength=352800;for frame in 0..<352800 {let value=Float(0.7*sin(2*Double.pi*440*Double(frame)/rate));for c in 0..<2 {buffer.floatChannelData![c][frame]=value}}
do {let file=try AVAudioFile(forWriting:tone,settings:[AVFormatIDKey:kAudioFormatLinearPCM,AVSampleRateKey:rate,AVNumberOfChannelsKey:2,AVLinearPCMBitDepthKey:16]);try file.write(from:buffer)}
let engine=StudioAudioEngine(data:root,assets:root),controls:[String:Any]=["fadeIn":1.0,"fadeOut":1.0,"span":8.0,"offset":0.0,"duck":["floor":0.2,"attack":0.5,"release":0.5]],speech:[[String:Any]]=[["start":2.0,"end":4.0]],clip:[String:Any]=["id":"music","src":"app:/data/tone.wav","start":0.0,"sourceStart":0.0,"sourceEnd":8.0,"gain":1.0,"mix":controls],mix=try StudioAudioEngine.Mix(engine:engine,spec:["duration":8.0,"origin":0.0,"speech":speech,"clips":[clip]])
func peak(_ at:Double)throws->Float{let buffer=try mix.fill(at:Int64((at*rate).rounded()),count:4096);return (0..<Int(buffer.frameLength)).reduce(0){max($0,abs(buffer.floatChannelData![0][$1]))}}
func check(_ value:Bool,_ label:String){if !value {fatalError(label)}}
check(try peak(1.1)>0.69,"Full bed level missing");check(try peak(2.5)<0.141,"Bed did not duck");check(try peak(4.1)<0.4,"Release missing");check(try peak(5)>0.69,"Bed did not recover");check(try peak(7.5)<0.36,"Fade-out missing");check(try peak(0.1)<0.15,"Fade-in missing")
let original=try mix.fill(at:Int64((2.7*rate).rounded()),count:4096),expected=Array(UnsafeBufferPointer(start:original.floatChannelData![0],count:4096));var cropped=clip,croppedControls=controls;croppedControls["offset"]=2.5;cropped["sourceStart"]=2.5;cropped["sourceEnd"]=3.5;cropped["mix"]=croppedControls
let audition=try StudioAudioEngine.Mix(engine:engine,spec:["duration":1.0,"origin":2.5,"speech":speech,"clips":[cropped]]),heard=try audition.fill(at:Int64((0.2*rate).rounded()),count:4096)
check(zip(expected,UnsafeBufferPointer(start:heard.floatChannelData![0],count:4096)).allSatisfy{abs($0.0-$0.1)<0.000001},"Contextual audition changed fade/duck clock")
print("Native music mix: fades, scheduled voice ducking, release and exact contextual clock passed")
