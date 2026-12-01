import {test, expect} from 'bun:test';
import {downloadRecording} from '../recording-download';
import {answer} from '../app';
const id = '11111111-1111-4111-8111-111111111111';
function memory() {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    storage: {
      fs: {
        flock: async () => ({unlock: async () => {}}),
        readFile: async (p: string) => {
          const b = files.get(p);
          if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return b;
        },
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b);
        },
        rename: async (a: string, b: string) => {
          files.set(b, files.get(a)!);
          files.delete(a);
        },
        rm: async (p: string) => {
          files.delete(p);
        },
      },
    } as any,
  };
}
test('file-body downloads never materialize a large HTTP response in JavaScript', async () => {
  const m = memory(),
    original = globalThis.fetch;
  let options: any;
  try {
    globalThis.fetch = (async (_url: any, init: any) => {
      options = init;
      m.files.set(init.exactBodyTo, new Uint8Array([1, 2, 3]));
      return {
        ok: true,
        exactBodyTo: {path: init.exactBodyTo, bytes: 70 * 1024 * 1024},
        arrayBuffer: () => {
          throw new Error('Must not buffer');
        },
      };
    }) as any;
    const native = {
      available: true,
      later: async (request: any) => {
        expect(request.op).toBe('verifyDownload');
        expect(request.duration).toBe(1500);
        return {ok: true};
      },
    } as any;
    expect(await downloadRecording(m.storage, 'https://service.test', 'test-only', id, 1500, native)).toBe(
      'app:/data/' + id + '.wav',
    );
    expect(options.exactIndependentHttp.maxResponseBytes).toBeGreaterThan(70 * 1024 * 1024);
    expect(options.exactTimeout).toBe(180000);
    expect(m.files.size).toBe(1);
  } finally {
    globalThis.fetch = original;
  }
});
test('failed body or native validation preserves the completed immutable recording and removes staging', async () => {
  const m = memory(),
    original = globalThis.fetch,
    final = 'app:/data/' + id + '.wav';
  m.files.set(final, new Uint8Array([7]));
  try {
    for (const fail of ['body', 'validation']) {
      globalThis.fetch = (async (_url: any, init: any) => {
        m.files.set(init.exactBodyTo, new Uint8Array([9]));
        if (fail === 'body') throw new Error('Interrupted');
        return {ok: true, exactBodyTo: {path: init.exactBodyTo, bytes: 1}};
      }) as any;
      const native = {available: true, later: async () => ({ok: false, error: 'Invalid WAV'})} as any;
      await expect(downloadRecording(m.storage, 'https://service.test', 'test-only', id, 1, native)).rejects.toThrow();
      expect(m.files.get(final)).toEqual(new Uint8Array([7]));
      expect(m.files.size).toBe(1);
    }
  } finally {
    globalThis.fetch = original;
  }
});
test('invalid job identities are rejected before any recording request or write', async () => {
  const m = memory(),
    store = {get: async () => 'test-only', set: async () => {}} as any,
    original = globalThis.fetch;
  let requests = 0;
  try {
    globalThis.fetch = (async () => {
      requests++;
      return Response.json({id: '../escape', project: {duration: 1}});
    }) as any;
    const result = await answer('download', ['https://service.test', ''], store, m.storage);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('identity');
    expect(requests).toBe(1);
    expect(m.files.size).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});
test('episode timing is validated before downloading any line', async () => {
  const m = memory(),
    store = {get: async () => 'test-only', set: async () => {}} as any,
    original = globalThis.fetch;
  let audio = 0;
  try {
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('/v1/audio/')) audio++;
      return Response.json({
        status: 'ready_for_review',
        pause: 1,
        lines: [{project: {duration: 4000, peaks: [0]}}, {project: {duration: 4000, peaks: [0]}}],
      });
    }) as any;
    const result = await answer('openProduction', ['https://service.test', '', id, '', 0, 1], store, m.storage);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('two hours');
    expect(audio).toBe(0);
    expect(m.files.size).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});
