"""Start a non-root service only from the exact source archive pinned in its image."""
import sys,hashlib,tarfile,io,os,pathlib,re

def start(expected):
 if not re.fullmatch('[a-f0-9]{64}',expected):raise SystemExit('Invalid deployment identity.')
 archive=pathlib.Path('/data/deployment-sources')/(expected+'.tar.xz')
 if archive.is_symlink() or archive.stat().st_size>2*1024*1024:raise SystemExit('Invalid deployment source archive.')
 body=archive.read_bytes()
 if hashlib.sha256(body).hexdigest()!=expected:raise SystemExit('Deployment source identity mismatch.')
 allowed={'service/server.ts','service/aadd_worker.py','service/console.html','tools/audio_metadata.py'}
 with tarfile.open(fileobj=io.BytesIO(body),mode='r:xz') as tar:
  members=tar.getmembers()
  if len(members)!=len(allowed) or {m.name for m in members}!=allowed or any(not m.isfile() or m.size>2*1024*1024 for m in members) or sum(m.size for m in members)>2*1024*1024:raise SystemExit('Invalid deployment source contents.')
  for member in members:
   target=pathlib.Path('/app')/member.name
   target.parent.mkdir(parents=True,exist_ok=True)
   target.write_bytes(tar.extractfile(member).read())
 os.execvp('bun',['bun','/app/service/server.ts'])

if __name__=='__main__':start(sys.argv[1])
