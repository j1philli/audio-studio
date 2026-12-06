"""Publish the authorized private service with bounded, idempotent source transfer.

Uses the existing default Coolify CLI context without exposing its credential.
--prepare-only retains source privately and verifies it, without changing the app.
Normal self-contained Dockerfile builds are independent of this Coolify bootstrap.
"""
import argparse,base64,hashlib,json,pathlib,subprocess,time,urllib.request,urllib.error,urllib.parse,shlex,re,secrets,socket,threading,http.server,ipaddress
ROOT=pathlib.Path(__file__).resolve().parents[1]
APP='9nsykbykogzicuk8xx788jcn'

def source_commands(digest,url,directory='/data/deployment-sources'):
 if not re.fullmatch('[a-f0-9]{64}',digest):raise ValueError('Invalid source identity.')
 parsed=urllib.parse.urlsplit(url)
 if parsed.scheme!='http' or not parsed.hostname or not ipaddress.ip_address(parsed.hostname).is_private or parsed.username or parsed.password or parsed.query or parsed.fragment or not re.fullmatch('/[A-Za-z0-9_-]{32}',parsed.path):raise ValueError('Use the temporary private source endpoint.')
 stage=str(pathlib.PurePosixPath(directory)/(parsed.path[1:]+'.part'));target=str(pathlib.PurePosixPath(directory)/(digest+'.tar.xz'));q=shlex.quote
 verify=lambda path:"printf '%s\\n' "+q(digest+'  '+path)+' | sha256sum -c -'
 # python3 rather than curl: the image always has it, and these steps run inside the app container.
 fetch="import sys,urllib.request as u;open(sys.argv[2],'wb').write(u.urlopen(sys.argv[1],timeout=30).read())"
 steps=[('mkdir','mkdir -p '+q(directory)),('fetch','python3 -c '+q(fetch)+' '+q(url)+' '+q(stage)),('verify-in',verify(stage)),('install','mv -n '+q(stage)+' '+q(target)),('verify-source',verify(target)),('cleanup','rm -f '+q(stage))]
 if any(len(command.encode())>255 for _,command in steps):raise ValueError('Coolify limits each task command to 255 bytes.')
 return steps

class ArtifactServer:
 def __init__(self,body,bind,allowed):self.body=body;self.bind=bind;self.allowed=allowed;self.token=secrets.token_urlsafe(24)
 def __enter__(self):
  owner=self
  class Handler(http.server.BaseHTTPRequestHandler):
   def log_message(self,*args):pass
   def do_GET(self):
    if self.path!='/'+owner.token or self.client_address[0] not in owner.allowed:self.send_error(404);return
    self.send_response(200);self.send_header('Content-Type','application/octet-stream');self.send_header('Content-Length',str(len(owner.body)));self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(owner.body)
  self.server=http.server.ThreadingHTTPServer((self.bind,0),Handler);self.server.daemon_threads=True;self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start();return 'http://'+self.bind+':'+str(self.server.server_port)+'/'+self.token
 def __exit__(self,*args):self.server.shutdown();self.server.server_close();self.thread.join(timeout=5)

def backup_command(digest):
 """A fresh online SQLite backup named for this deployment's source, so every deploy has its own restore point."""
 name='/data/backups/pre-'+digest[:12]+'.sqlite'
 return 'mkdir -p /data/backups; test -e '+name+' || python3 -c '+shlex.quote("import sqlite3; sqlite3.connect('/data/studio.sqlite').backup(sqlite3.connect('"+name+"'))")
def prune_command(digest,keep=5,directory='/data/backups'):
 """Keep the newest `keep` pre-deploy backups by mtime, plus this deploy's own (a redeploy of an older source reuses an older file).
 Pruned files take their -wal/-shm with them; rollback-*.sqlite and one-off *.json backups are never touched."""
 if not re.fullmatch('[a-f0-9]{64}',digest) or keep<2:raise ValueError('Invalid backup retention.')
 return 'cd '+shlex.quote(directory)+'&&ls -t pre-*.sqlite|tail -n +'+str(keep+1)+'|grep -vx pre-'+digest[:12]+'.sqlite|while read f;do rm -f "$f" "$f-wal" "$f-shm";done'
OWNERSHIP='chown -hR 1000:1000 /data'

class Coolify:
 def __init__(self,context):
  self.context=context;self.base=context['fqdn'].rstrip('/')
  if not self.base.endswith('/api/v1'):self.base+='/api/v1'
 def request(self,method,path,payload=None):
  body=None if payload is None else json.dumps(payload).encode()
  req=urllib.request.Request(self.base+path,data=body,headers={'Authorization':'Bearer '+self.context['token'],'Content-Type':'application/json'},method=method)
  try:
   with urllib.request.urlopen(req,timeout=30) as response:
    raw=response.read(2*1024*1024)
    return json.loads(raw) if raw else None
  except urllib.error.HTTPError as error:
   if method=='DELETE' and error.code==404:return None
   raise RuntimeError('Coolify rejected '+method+' '+path+' (HTTP '+str(error.code)+').') from None
  except Exception:raise RuntimeError('Coolify request did not complete: '+method+' '+path+'. Inspect the recorded state before repeating deployment.') from None

def retain_task(api,state,state_path,label,program):
 if len(program.encode())>255:raise ValueError('Coolify task command exceeds 255 bytes.')
 def save():state_path.write_text(json.dumps(state,indent=2))
 if label in state['completed']:return
 task=api.request('POST',f'/applications/{APP}/scheduled-tasks',{'name':'audio-source-'+state['hash'][:12]+'-'+label,'command':program,'frequency':'0 0 1 1 *','enabled':False,'timeout':60})
 uid=task.get('uuid') or task.get('data',{}).get('uuid')
 if not uid:raise RuntimeError('Coolify did not return the private transfer task identity.')
 state['pending'][label]=uid;save();terminal=False
 try:
  api.request('POST',f'/applications/{APP}/scheduled-tasks/{uid}/execute')
  deadline=time.monotonic()+55
  while time.monotonic()<deadline:
   rows=api.request('GET',f'/applications/{APP}/scheduled-tasks/{uid}/executions')
   if isinstance(rows,dict):rows=rows.get('data',[])
   if rows:
    row=rows[0];status=row.get('status')
    if status=='success':
     terminal=True;state['completed'].append(label);state['pending'].pop(label,None);save();print('Completed '+label,flush=True);return
    if status in ['failed','failure','error']:
     terminal=True;(ROOT/'.tools'/('coolify-transfer-failure-'+state['hash'][:12]+'-'+label+'.json')).write_text(json.dumps(row));raise RuntimeError('Private transfer failed at '+label+'; details retained locally without logging source or credentials.')
   time.sleep(1)
  raise RuntimeError('Private transfer is still pending at '+label+'; retained task '+uid+'.')
 finally:
  if terminal:api.request('DELETE',f'/applications/{APP}/scheduled-tasks/{uid}')

def main():
 parser=argparse.ArgumentParser();parser.add_argument('--prepare-only',action='store_true');args=parser.parse_args()
 subprocess.run(['python3',str(ROOT/'tools/coolify_bundle.py')],cwd=ROOT,check=True)
 config=json.loads((pathlib.Path.home()/'.config/coolify/config.json').read_text());contexts=[item for item in config['instances'] if item.get('default')]
 if len(contexts)!=1:raise RuntimeError('Select exactly one existing default Coolify context first.')
 api=Coolify(contexts[0]);app=api.request('GET',f'/applications/{APP}')
 if 'https://audio.j1philli.gg' not in [s.rstrip('/') for s in (app.get('fqdn') or '').split(',')]:raise RuntimeError('The selected context does not name the authorized audio service.')
 meta=json.loads((ROOT/'.tools/coolify-source.json').read_text());body=pathlib.Path(meta['path']).read_bytes();digest=hashlib.sha256(body).hexdigest()
 if digest!=meta['hash'] or len(body)>2*1024*1024:raise RuntimeError('Deployment source changed after packaging.')
 state_path=ROOT/'.tools'/('coolify-transfer-'+digest+'.json')
 state=json.loads(state_path.read_text()) if state_path.exists() else {'hash':digest,'context':contexts[0]['name'],'completed':[],'pending':{}}
 if state['hash']!=digest or state['context']!=contexts[0]['name']:raise RuntimeError('Deployment transfer belongs to another context.')
 with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as route:
  route.connect(('192.168.1.88',80));bind=route.getsockname()[0]
 if not ipaddress.ip_address(bind).is_private:raise RuntimeError('Private home-network source transport is unavailable.')
 with ArtifactServer(body,bind,{'192.168.1.88'}) as url:
  transfer=url.rsplit('/',1)[1][:8]
  for label,program in source_commands(digest,url):retain_task(api,state,state_path,transfer+'-'+label,program)
 if args.prepare_only:print('Private deployment source is verified; the hosted service is unchanged.');return
 retain_task(api,state,state_path,transfer+'-backup',backup_command(digest))
 retain_task(api,state,state_path,transfer+'-backup-check','test -s /data/backups/pre-'+digest[:12]+'.sqlite')
 retain_task(api,state,state_path,transfer+'-backup-prune',prune_command(digest))
 retain_task(api,state,state_path,transfer+'-ownership',OWNERSHIP)
 retain_task(api,state,state_path,transfer+'-owner-stat','stat -c %u:%g /data /data/studio.sqlite')
 content=(ROOT/'.tools/coolify.Dockerfile').read_bytes()
 if len(base64.b64encode(content))>120000:raise RuntimeError('Bootstrap exceeds the remote argument bound.')
 api.request('PATCH',f'/applications/{APP}',{'dockerfile':base64.b64encode(content).decode()})
 if state.get('deployment'):
  print('Deployment already recorded: '+str(state['deployment']));return
 if state.get('deployAttempted'):raise RuntimeError('Deployment reply was uncertain. Resolve the existing Coolify deployment before submitting another.')
 state['deployAttempted']=True;state_path.write_text(json.dumps(state,indent=2))
 # Use the supported CLI dispatch, which sends the correct deployment API method.
 # An uncertain result leaves deployAttempted set so a retry cannot duplicate work.
 try:
  reply=subprocess.run(['coolify','deploy','uuid',APP,'--context',contexts[0]['name'],'--format','json'],capture_output=True,text=True,timeout=60)
  if reply.returncode:raise ValueError('rejected')
  result=json.loads(reply.stdout)
  if not isinstance(result,dict) or not any(isinstance(item,dict) and item.get('resource_uuid')==APP and item.get('deployment_uuid') for item in result.get('deployments',[])):raise ValueError('missing deployment identity')
 except Exception:raise RuntimeError('Coolify CLI did not confirm deployment. Inspect the existing recorded attempt before repeating it.') from None
 state['deployment']=result;state_path.write_text(json.dumps(state,indent=2));(ROOT/'.tools/n9-last-deployment.json').write_text(json.dumps({'sourceHash':digest,'result':result},indent=2))
 print('Deployment requested; source SHA-256 '+digest,flush=True)

if __name__=='__main__':
 try:main()
 except Exception as error:raise SystemExit(str(error))
