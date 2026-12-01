"""Create a second local performance of Maya's first line; no provider calls."""
import pathlib,tempfile,subprocess,wave,struct,json
root=pathlib.Path(__file__).resolve().parents[1]
fixture=json.loads((root/'studio/fixture.json').read_text())
with tempfile.TemporaryDirectory() as folder:
 aiff=pathlib.Path(folder)/'take.aiff'
 subprocess.run(['say','-v','Samantha','-r','195','-o',str(aiff),fixture['segments'][0]['text']],check=True)
 target=root/'studio/assets/maya-alternate.wav'
 subprocess.run(['ffmpeg','-v','error','-y','-i',str(aiff),'-ar','24000','-ac','1','-c:a','pcm_s16le',str(target)],check=True)
 with wave.open(str(target)) as source:
  samples=struct.unpack('<'+'h'*source.getnframes(),source.readframes(source.getnframes()))
 peaks=[max(abs(v) for v in samples[i:i+1200])/32768 for i in range(0,len(samples),1200)]
 metadata={'duration':len(samples)/24000,'peaks':peaks,'text':fixture['segments'][0]['text']}
 (root/'studio/take-fixture.json').write_text(json.dumps(metadata))
 print(f'Local Maya alternate: {metadata["duration"]:.3f}s')
