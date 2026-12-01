import {createHash} from 'node:crypto';
/** Presigned Fish upload slots are used once with a checked public DNS address. */
import {request} from 'node:https';
import {createReadStream, statSync} from 'node:fs';
import {publicAudioTarget} from './public-audio';
export async function uploadPublicAudio(url: string, path: string, expectedHash?: string) {
  const target = await publicAudioTarget(url),
    size = statSync(path).size;
  if (size < 45 || size > 64 * 1024 * 1024) throw new Error('Use a voice reference no larger than 64 MiB.');
  return new Promise<void>((resolve, reject) => {
    let settled = false,
      bytes = 0;
    const digest = createHash('sha256'),
      source = createReadStream(path),
      finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        source.destroy();
        error ? reject(error) : resolve();
      },
      req = request(
        target.url,
        {
          method: 'PUT',
          headers: {'Content-Type': 'audio/wav', 'Content-Length': size},
          lookup: ((_host: any, options: any, callback: any) =>
            options.all
              ? callback(null, [target.address])
              : callback(null, target.address.address, target.address.family)) as any,
        },
        response => {
          response.resume();
          response.on('end', () => {
            const successful = response.statusCode && response.statusCode >= 200 && response.statusCode < 300;
            if (!successful) {
              finish(
                new Error(
                  'Fish reference upload returned ' +
                    response.statusCode +
                    '. Inspect the retained upload receipt before preparing a separate upload.',
                ),
              );
              return;
            }
            finish(
              bytes === size && (!expectedHash || digest.digest('hex') === expectedHash)
                ? undefined
                : new Error('The uploaded bytes do not match the verified reference identity.'),
            );
          });
          response.on('error', error => finish(error));
        },
      ),
      timer = setTimeout(() => req.destroy(new Error('Voice reference upload timed out.')), 180000);
    req.setTimeout(30000, () => req.destroy(new Error('Voice reference upload stopped responding.')));
    req.on('error', error => finish(error));
    source.on('error', error => req.destroy(error));
    source.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > size) req.destroy(new Error('The reference changed during upload.'));
      else digest.update(chunk as Buffer);
    });
    source.pipe(req);
  });
}
