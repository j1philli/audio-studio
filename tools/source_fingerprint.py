"""Record first-party source provenance before native builds and checks."""
import argparse,hashlib,json,pathlib,sys,re,urllib.parse
root=pathlib.Path(__file__).resolve().parents[1]
parser=argparse.ArgumentParser();parser.add_argument('--write');parser.add_argument('--manifest');args=parser.parse_args()
skip={'.exact','.gen','target','node_modules','__pycache__'}
suffixes={'.js','.mjs','.ts','.contract','.tamber','.forma','.swift','.py','.sh','.html','.json','.yml','.in','.wav','.png','.txt','.md'}
lock=(root/'bun.lock').read_text()
urls=re.findall(r'https?://[^\s"\']+',lock)
if any('.tgz' in url and urllib.parse.urlsplit(url).netloc!='registry.npmjs.org' for url in urls):
 print('Lockfile contains non-public package tarball URLs; use the public registry before packaging.',file=sys.stderr);sys.exit(1)
files={}
for folder in ['service','studio','tools','deploy']:
 for path in (root/folder).rglob('*'):
  rel=path.relative_to(root)
  if not path.is_file() or any(p in skip for p in rel.parts) or path.suffix not in suffixes or path.name.endswith('.d.ts') or path.name in {'n5-native-preflight.test.contract','n6-large-download.test.contract'}:continue
  files[str(rel)]=hashlib.sha256(path.read_bytes()).hexdigest()
for name in ['Dockerfile','.dockerignore','package.json','bun.lock','tsconfig.json']:
 files[name]=hashlib.sha256((root/name).read_bytes()).hexdigest()
body=json.dumps(dict(sorted(files.items())),indent=2,sort_keys=True)+'\n'
if args.manifest:
 expected=json.loads((root/args.manifest).read_text());bad=sorted(k for k in set(expected)|set(files) if expected.get(k)!=files.get(k))
 if bad:print('Frozen source changed: '+', '.join(bad),file=sys.stderr);sys.exit(1)
 body=(root/args.manifest).read_text()
if args.write:(root/args.write).write_text(body)
print('source sha256 '+hashlib.sha256(body.encode()).hexdigest()+'; '+str(len(files))+' first-party files')
