/** Public HTTPS downloads pin the checked DNS answer and re-check every redirect. */
import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {isIP} from 'node:net';
export function publicAddress(address: string) {
  if (isIP(address) === 4) {
    const n = address.split('.').map(Number);
    return !(
      n[0] === 0 ||
      n[0] === 10 ||
      n[0] === 127 ||
      n[0] >= 224 ||
      (n[0] === 169 && n[1] === 254) ||
      (n[0] === 172 && n[1] >= 16 && n[1] <= 31) ||
      (n[0] === 192 && n[1] === 168) ||
      (n[0] === 100 && n[1] >= 64 && n[1] <= 127) ||
      (n[0] === 198 && (n[1] === 18 || n[1] === 19)) ||
      (n[0] === 192 && n[1] === 0) ||
      (n[0] === 192 && n[1] === 88 && n[2] === 99) ||
      (n[0] === 198 && n[1] === 51 && n[2] === 100) ||
      (n[0] === 203 && n[1] === 0 && n[2] === 113)
    );
  }
  if (isIP(address) === 6) {
    const text = address.toLowerCase();
    return (
      /^[23]/.test(text) &&
      !text.startsWith('2001:db8:') &&
      !text.startsWith('2002:') &&
      !text.startsWith('3fff:') &&
      !(text.startsWith('2001:') && parseInt(text.split(':')[1] || '0', 16) < 0x200)
    );
  }
  return false;
}
export async function publicAudioTarget(value: string, resolver = lookup) {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    isIP(url.hostname) ||
    url.hostname.startsWith('[') ||
    /(?:^|\.)(localhost|local|internal|home|lan)$/i.test(url.hostname)
  )
    throw new Error('Choose a public HTTPS audio source.');
  const addresses = await resolver(url.hostname, {all: true});
  if (!addresses.length || addresses.some(a => !publicAddress(a.address)))
    throw new Error('This audio source does not resolve only to public addresses.');
  return {url, address: addresses.find(a => a.family === 4) ?? addresses[0]};
}
export async function publicAudioResponse(
  value: string,
  maxBytes = 64 * 1024 * 1024,
  signal?: AbortSignal,
  redirects = 0,
): Promise<Response> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 200 * 1024 * 1024)
    throw new Error('Invalid public audio download limit.');
  if (redirects > 3) throw new Error('The audio source redirected too many times.');
  const target = await publicAudioTarget(value);
  return new Promise((resolve, reject) => {
    let complete = false;
    const req = request(
      target.url,
      {
        method: 'GET',
        headers: {Accept: 'audio/*,application/octet-stream', 'User-Agent': 'AudioStudioTrial/0.9'},
        lookup: ((_hostname: any, options: any, callback: any) =>
          options.all
            ? callback(null, [target.address])
            : callback(null, target.address.address, target.address.family)) as any,
      },
      res => {
        const status = res.statusCode ?? 500;
        if (status >= 300 && status < 400 && res.headers.location) {
          complete = true;
          clearTimeout(deadline);
          signal?.removeEventListener('abort', abort);
          res.destroy();
          void publicAudioResponse(
            new URL(res.headers.location, target.url).href,
            maxBytes,
            signal,
            redirects + 1,
          ).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          complete = true;
          clearTimeout(deadline);
          signal?.removeEventListener('abort', abort);
          res.destroy();
          reject(new Error('The audio source returned ' + status + '.'));
          return;
        }
        if (Number(res.headers['content-length']) > maxBytes) {
          complete = true;
          clearTimeout(deadline);
          signal?.removeEventListener('abort', abort);
          res.destroy();
          reject(new Error('The public recording exceeds the download limit.'));
          return;
        }
        let bytes = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            res.on('data', (chunk: Buffer) => {
              if (complete) return;
              bytes += chunk.length;
              if (bytes > maxBytes) {
                res.destroy(new Error('The public recording exceeds the download limit.'));
                return;
              }
              controller.enqueue(new Uint8Array(chunk));
            });
            res.on('end', () => {
              complete = true;
              clearTimeout(deadline);
              signal?.removeEventListener('abort', abort);
              controller.close();
            });
            res.on('error', error => {
              complete = true;
              clearTimeout(deadline);
              signal?.removeEventListener('abort', abort);
              controller.error(error);
            });
          },
          cancel() {
            complete = true;
            clearTimeout(deadline);
            signal?.removeEventListener('abort', abort);
            res.destroy();
          },
        });
        resolve(
          new Response(stream, {
            status,
            headers: {'Content-Type': String(res.headers['content-type'] ?? 'application/octet-stream')},
          }),
        );
      },
    );
    const abort = () => req.destroy(new Error('Audio download cancelled.')),
      deadline = setTimeout(() => req.destroy(new Error('Audio download deadline exceeded.')), 180000);
    signal?.addEventListener('abort', abort, {once: true});
    req.on('error', error => {
      if (!complete) {
        complete = true;
        clearTimeout(deadline);
        signal?.removeEventListener('abort', abort);
        reject(error);
      }
    });
    req.setTimeout(30000, () => req.destroy(new Error('Audio source stopped responding.')));
    if (signal?.aborted) abort();
    else req.end();
  });
}
