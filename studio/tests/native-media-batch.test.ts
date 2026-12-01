import {test, expect} from 'bun:test';
import {answer} from '../app';
import {makeProject, openDocument, peakBins} from '../model';
import {packDocument} from '../document-codec';
import type {Storage, Store, NativeModule} from '../app.contract.d.ts';
test('edits check hundreds of immutable paths in one fresh native request and detect the next deletion', async () => {
  const count = 650,
    assets = Array.from({length: count}, () => {
      const id = crypto.randomUUID();
      return {id, src: 'app:/data/recordings/' + id + '.wav', duration: 1, bins: peakBins([0.1, 0.3], 1)};
    }),
    project = {
      ...makeProject(),
      assets,
      segments: assets.map((a, i) => ({
        id: String(i + 1),
        speaker: i % 2 ? 'Eli' : 'Maya',
        text: 'Distinct source ' + i,
        start: i,
        end: i + 1,
        gain: 1,
        assetId: a.id,
        sourceStart: 0,
        sourceEnd: 1,
      })),
      duration: count,
    },
    files = new Map<string, Uint8Array>([
      ['app:/data/project.json', new TextEncoder().encode(JSON.stringify(packDocument(openDocument(project))))],
    ]);
  let stats = 0,
    requests = 0,
    available = true;
  const storage = {
      fs: {
        readFile: async (path: string) => {
          const body = files.get(path);
          if (!body) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return body.slice().buffer;
        },
        atomicWriteFile: async (path: string, body: Uint8Array) => {
          files.set(path, body);
        },
        flock: async () => ({unlock: async () => {}}),
        stat: async () => {
          stats++;
          return {size: 42};
        },
      },
    } as unknown as Storage,
    store = {get: async () => null, set: async () => {}} as unknown as Store,
    native = {
      available: true,
      later: async (request: any) => {
        expect(request.op).toBe('mediaStatus');
        expect(request.paths).toHaveLength(count);
        requests++;
        return {mediaStatus: true, available};
      },
    } as unknown as NativeModule;
  expect((await answer('setGain', [project.src, '1', 0.4], store, storage, native)).ok).toBe(true);
  expect(requests).toBe(1);
  expect(stats).toBe(0);
  available = false;
  const failed = await answer('setGain', [project.src, '1', 0.2], store, storage, native);
  expect(failed.ok).toBe(false);
  expect(failed.error).toContain('unavailable');
  expect(requests).toBe(2);
  expect((await answer('project', [], store, storage)).revision).toBe(1);
});
