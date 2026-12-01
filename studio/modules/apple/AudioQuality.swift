import Foundation
import AVFoundation

// Measurements of the existing audible mix, not a speech-quality or LUFS score.
final class StudioAudioQuality {
    private let engine: StudioAudioEngine
    init(engine:StudioAudioEngine) { self.engine=engine }
    func measure(_ spec:[String:Any],silenceDBFS:Double = -45,minimumSilence:Double = 1.2,cancelled:()->Bool = { false },progress:(Double)->Void = { _ in }) throws -> [String:Any] {
        guard silenceDBFS.isFinite, silenceDBFS >= -120, silenceDBFS <= 0, minimumSilence.isFinite, minimumSilence >= 0.1, minimumSilence <= 60 else { throw engine.fail("Choose a silence threshold from -120 to 0 dBFS and a duration from 0.1 to 60 seconds.") }
        let mix=try StudioAudioEngine.Mix(engine:engine,spec:spec,cancelled:cancelled), rate=StudioAudioEngine.rate,window=Int(rate/10),encoded=try JSONSerialization.data(withJSONObject:spec,options:[.sortedKeys])
        var position:Int64=0,totalEnergy:Double=0,windowEnergy:Double=0,windowFrames=0,windowStart:Int64=0,silentStart:Int64?,silences:[[String:Double]]=[],clipping:[[String:Double]]=[],truncated=false
        let threshold=pow(10,silenceDBFS/10)
        func silenceEnd(_ end:Int64) { if let start=silentStart { if Double(end-start)/rate >= minimumSilence { if silences.count<500 { silences.append(["start":Double(start)/rate,"end":Double(end)/rate]) } else { truncated=true } };silentStart=nil } }
        func completeWindow(_ end:Int64) { let silent=windowEnergy/Double(max(1,windowFrames*2)) <= threshold;if silent { if silentStart==nil { silentStart=windowStart } } else { silenceEnd(windowStart) };windowStart=end;windowEnergy=0;windowFrames=0 }
        var lastProgress = -1
        progress(0)
        while position<mix.frames {
            if cancelled() { throw engine.fail("Audio check cancelled. No verification was saved.") }
            let count=Int(min(4096,mix.frames-position)),before=mix.clipped,buffer=try mix.fill(at:position,count:count)
            // Peak/clipped count are measured before the engine clamps audible PCM.
            // Event windows have one 4096-frame block of positional resolution.
            if mix.clipped>before { let lo=Double(position)/rate,hi=Double(position+Int64(count))/rate;if let previous=clipping.last,abs(previous["end"]!-lo)<1/rate { clipping[clipping.count-1]["end"]=hi } else if clipping.count<500 { clipping.append(["start":lo,"end":hi]) } else { truncated=true } }
            for frame in 0..<count {
                var energy:Double=0
                for channel in 0..<2 { let sample=Double(buffer.floatChannelData![channel][frame]);energy+=sample*sample }
                totalEnergy+=energy;windowEnergy+=energy;windowFrames+=1
                if windowFrames==window { completeWindow(position+Int64(frame)+1) }
            }
            position+=Int64(count)
            let percent=Int(Double(position)/Double(mix.frames)*100)
            if percent != lastProgress { progress(Double(position)/Double(mix.frames));lastProgress=percent }
        }
        if cancelled() { throw engine.fail("Audio check cancelled. No verification was saved.") }
        if windowFrames>0 { completeWindow(mix.frames) };silenceEnd(mix.frames)
        let mean=totalEnergy/Double(max(1,mix.frames*2)),rms=sqrt(mean),db=20*log10(max(0.00000001,rms))
        return ["ok":true,"specHash":engine.digest(String(decoding:encoded,as:UTF8.self)),"duration":mix.duration,"frames":mix.frames,"samplePeak":Double(mix.peak),"clippedSamples":mix.clipped,"rms":rms,"rmsDBFS":db,"silenceDBFS":silenceDBFS,"minimumSilence":minimumSilence,"silenceWindows":silences,"clippingWindows":clipping,"silenceResolution":0.1,"clippingResolution":4096/rate,"windowsTruncated":truncated,"measurement":"sample peak before clipping; RMS and silence of audible clamped PCM; not true peak or LUFS"]
    }
}
