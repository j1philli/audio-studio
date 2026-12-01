"""Open a fresh Fish consent flow for the hosted trial, without printing credentials."""
import json
import pathlib
import subprocess
import urllib.parse
import urllib.request

root = pathlib.Path(__file__).resolve().parents[1]
settings = json.loads((root / 'deploy/coolify.json').read_text())
origin = settings['serviceOrigin']
if not origin.startswith('https://'):
    raise SystemExit('Hosted Fish sign-in requires verified HTTPS.')
token = (root / '.runtime/pairing-token').read_text().strip()
headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}
request = urllib.request.Request(origin + '/v1/status', headers=headers)
with urllib.request.urlopen(request, timeout=20) as response:
    if json.load(response)['connected']:
        print('Fish is already connected to the hosted service.')
        raise SystemExit(0)
request = urllib.request.Request(origin + '/connect', data=b'{}', headers=headers)
with urllib.request.urlopen(request, timeout=30) as response:
    url = json.load(response).get('url', '')
parsed = urllib.parse.urlparse(url)
callback = urllib.parse.parse_qs(parsed.query).get('redirect_uri', [''])[0]
if parsed.scheme != 'https' or parsed.hostname != 'fish.audio' or callback != origin + '/oauth/callback':
    raise SystemExit('Unexpected Fish sign-in destination or callback. Check the deployment origin.')
subprocess.run(['open', url], check=True)
print('Complete Fish sign-in in the opened window. No credentials were printed.')
