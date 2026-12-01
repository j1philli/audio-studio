// The app's small JSON state (the library, the listening place, mailboxes, provider and music caches…) in the app
// database (docs/STATE-ARCHITECTURE.md), one row per former file, keyed by that file's path. `stateFs(storage)` reads
// and writes them with the file system's shape, so a module changes only which object it calls. A row that does not
// exist yet falls back to the legacy file, which the first write supersedes (the file stays as a backup).
import type {Storage} from './app.contract.d.ts';
import {database, rows, sql} from './db';

const encoder = new TextEncoder(),
  decoder = new TextDecoder();
export function stateFs(storage: object) {
  const s = storage as Storage;
  return {
    async readFile(path: string): Promise<ArrayBuffer> {
      const row = (await rows(await database(s), 'SELECT body FROM state_files WHERE path = ?', path))[0];
      if (row) return encoder.encode(String(row.body)).buffer as ArrayBuffer;
      return s.fs.readFile(path);
    },
    async atomicWriteFile(path: string, bytes: Uint8Array) {
      await (await database(s)).transaction([
        sql(
          'INSERT INTO state_files(path, body) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET body = excluded.body',
          path,
          decoder.decode(bytes),
        ),
      ]);
    },
    async rm(path: string) {
      await (await database(s)).transaction([sql('DELETE FROM state_files WHERE path = ?', path)]);
      await s.fs.rm(path).catch(() => {});
    },
  };
}
