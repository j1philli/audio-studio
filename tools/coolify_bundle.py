"""Build private hash-pinned service source and a small Coolify bootstrap image.

Coolify itself base64-wraps the Dockerfile in a remote shell argument. Only frozen
public dependencies and the verified launcher go inline; deployment source is sent
in bounded idempotent pieces to the existing private persistent volume.
"""
import io,tarfile,base64,pathlib,subprocess,hashlib,json
root=pathlib.Path(__file__).resolve().parents[1]
build=root/'.tools/coolify-service.js';build.parent.mkdir(exist_ok=True)
subprocess.run([str(root/'.tools/bun/bun-darwin-aarch64/bun'),'build',str(root/'service/server.ts'),'--target','bun','--packages','external','--minify','--outfile',str(build)],cwd=root,check=True,capture_output=True)
def archive(files):
 buf=io.BytesIO()
 with tarfile.open(fileobj=buf,mode='w:xz',preset=9) as tar:
  for name,path in files.items():
   body=path.read_bytes();info=tarfile.TarInfo(name);info.size=len(body);info.mode=0o644;info.mtime=0;tar.addfile(info,io.BytesIO(body))
 return buf.getvalue()
source=archive({'service/server.ts':build,'service/aadd_worker.py':root/'service/aadd_worker.py','service/console.html':root/'service/console.html','tools/audio_metadata.py':root/'tools/audio_metadata.py'})
if len(source)>2*1024*1024:raise SystemExit('Deployment source exceeds the 2 MiB bound.')
digest=hashlib.sha256(source).hexdigest();sourcePath=root/'.tools'/('coolify-source-'+digest+'.tar.xz');sourcePath.write_bytes(source)
deps=archive({'tools/install_aadd.sh':root/'tools/install_aadd.sh','package.json':root/'package.json','bun.lock':root/'bun.lock','tools/start_coolify.py':root/'tools/start_coolify.py'})
payload=base64.b64encode(deps).decode();chunks=[payload[i:i+16000] for i in range(0,len(payload),16000)];continuation=' \\\n  '
command="RUN printf '%s'"+continuation+continuation.join("'"+chunk+"'" for chunk in chunks)+" | base64 -d | python3 -c \"import lzma,sys;sys.stdout.buffer.write(lzma.decompress(sys.stdin.buffer.read()))\" | tar x\n"
docker=(root/'Dockerfile').read_text();copies=[line for line in docker.splitlines() if line.startswith('COPY ') and not line.startswith('COPY --from=')]
# COPY --from= lines copy build-stage output (the pinned, sha256-checked speech recognizer) and stay.
for i,line in enumerate(copies):docker=docker.replace(line+'\n',command if i==0 else '')
docker=docker.replace('CMD ["bun", "service/server.ts"]','CMD '+json.dumps(['python3','tools/start_coolify.py',digest]))
encoded=len(base64.b64encode(docker.encode()))
if encoded>120000:raise SystemExit('Bootstrap exceeds the remote argument bound.')
if 'COPY --from=asr' in (root/'Dockerfile').read_text() and 'COPY --from=asr' not in docker:raise SystemExit('The bootstrap lost the speech recognizer stage.')
out=root/'.tools/coolify.Dockerfile';out.write_text(docker)
(root/'.tools/coolify-source.json').write_text(json.dumps({'hash':digest,'path':str(sourcePath),'bytes':len(source),'dockerfileOuterBytes':encoded,'files':4},indent=2))
print(json.dumps({'sourceHash':digest,'sourceBytes':len(source),'dockerfileOuterBytes':encoded}))
