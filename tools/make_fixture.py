"""Build a reproducible local speech fixture; this is not Fish-generated audio."""
import subprocess, wave, json, struct, pathlib, tempfile
root = pathlib.Path(__file__).resolve().parents[1]
lines = [
 ('Maya', 'Samantha', 'Welcome to Signal and Sound. Today we are testing a new way to shape an audio story.'),
 ('Eli', 'Daniel', 'An agent builds the first draft. Then we listen, choose a passage, and make it our own.'),
 ('Maya', 'Samantha', 'Try seeking through the waveform. Lower the volume of a line, then close and reopen the app.'),
 ('Eli', 'Daniel', 'The audio and your edits should still be here, even when you are offline.')]
segments=[]; samples=bytearray(); rate=24000
with tempfile.TemporaryDirectory() as tmp:
 for i,(speaker,voice,text) in enumerate(lines):
  aiff=f'{tmp}/{i}.aiff'; wav=f'{tmp}/{i}.wav'
  subprocess.run(['say','-v',voice,'-r','172','-o',aiff,text],check=True)
  subprocess.run(['ffmpeg','-v','error','-y','-i',aiff,'-ar',str(rate),'-ac','1','-c:a','pcm_s16le',wav],check=True)
  with wave.open(wav) as f: data=f.readframes(f.getnframes())
  start=len(samples)/2/rate; samples.extend(data); end=len(samples)/2/rate
  segments.append(dict(id=str(i+1),speaker=speaker,text=text,start=start,end=end,gain=1))
  samples.extend(b'\0\0'*int(rate*.5))
with wave.open(str(root/'studio/assets/trial.wav'),'wb') as f:
 f.setparams((1,2,rate,0,'NONE','not compressed')); f.writeframes(samples)
values=struct.unpack('<'+'h'*(len(samples)//2),samples)
peaks=[max(abs(v) for v in values[i:i+1200])/32768 for i in range(0,len(values),1200)]
metadata=dict(title='Signal & Sound',episode='The first listen',provenance='Local system-voice test fixture',duration=len(values)/rate,segments=segments,peaks=peaks)
(root/'studio/fixture.json').write_text(json.dumps(metadata))
print(f'Fixture: {metadata["duration"]:.2f}s, {len(segments)} lines, {len(peaks)} measured peaks')
