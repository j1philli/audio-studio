"""Recover a restarted trial tunnel's address and update the service callback."""
import json
import os
import pathlib
import re
import subprocess
import urllib.request

root = pathlib.Path(__file__).resolve().parents[1]
resources = json.loads((root / 'deploy/coolify.json').read_text())
if resources.get('serviceOrigin'):
    raise SystemExit('A permanent service origin is configured; the retired trial tunnel must not replace it.')
result = subprocess.run(
    ['coolify', 'app', 'logs', resources['trialIngress'], '-n', '200'],
    capture_output=True, text=True, check=True,
)
urls = re.findall(r'https://[a-z0-9-]+\.trycloudflare\.com', result.stdout)
if not urls:
    raise SystemExit('No trial address found. Check the ingress application in Coolify.')
origin = urls[-1]
with urllib.request.urlopen(origin + '/health', timeout=20) as response:
    if response.status != 200:
        raise SystemExit('The tunnel cannot reach the generation service.')
print('Verified trial HTTPS:', origin)
env_file = root / '.runtime/ingress.env'
env_file.parent.mkdir(mode=0o700, exist_ok=True)
env_file.write_text('PUBLIC_ORIGIN=' + origin + '\n')
os.chmod(env_file, 0o600)
subprocess.run([
    'coolify', 'app', 'env', 'sync', resources['service'], '--file', str(env_file),
    '--build-time=false', '--runtime=true',
], check=True)
subprocess.run(['coolify', 'app', 'restart', resources['service']], check=True)
resources['trialOrigin'] = origin
(root / 'deploy/coolify.json').write_text(json.dumps(resources, indent=2) + '\n')
print('Service restart requested. Reconnect Fish if its registered callback used an older hostname.')
