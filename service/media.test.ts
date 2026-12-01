import {test, expect} from 'bun:test';
import {mkdtemp, rm, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {downloadMedia, processMedia, runMedia} from './media';
import {Worker} from './worker';
import {Store} from './store';
test('bounded downloads reject streamed oversize content and remove the incomplete file', async () => {
  const dir = await mkdtemp(tmpdir() + '/n6-media-');
  try {
    await expect(
      downloadMedia(
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(10));
              c.enqueue(new Uint8Array(10));
              c.close();
            },
          }),
        ),
        dir + '/raw',
        16,
      ),
    ).rejects.toThrow('download limit');
    expect(await Bun.file(dir + '/raw').exists()).toBe(false);
    await expect(
      downloadMedia(new Response(new Uint8Array(10), {headers: {'Content-Length': '1000'}}), dir + '/raw', 16),
    ).rejects.toThrow('download limit');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
test('media subprocess deadlines terminate work and oversized output is refused', async () => {
  await expect(runMedia([process.execPath, '-e', 'setTimeout(()=>{}, 10000)'], 50)).rejects.toThrow('timed out');
  await expect(
    runMedia([process.execPath, '-e', 'process.stdout.write("x".repeat(10000))'], 1000, 100),
  ).rejects.toThrow('output limit');
});
test('media processing rejects excessive duration before conversion and streams a valid fixture to bounded peaks', async () => {
  const dir = await mkdtemp(tmpdir() + '/n6-media-');
  try {
    await expect(
      processMedia('studio/assets/trial.wav', dir + '/too-long.wav', 'tools/audio_metadata.py', {seconds: 1}),
    ).rejects.toThrow('duration');
    expect(await Bun.file(dir + '/too-long.wav').exists()).toBe(false);
    const metadata = await processMedia('studio/assets/trial.wav', dir + '/valid.wav', 'tools/audio_metadata.py');
    expect(metadata.peaks).toHaveLength(480);
    expect(metadata.duration).toBeGreaterThan(20);
    expect(await Bun.file(dir + '/valid.wav').exists()).toBe(true);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}, 10000);

test('oversized provider output stays recoverable without a second paid submission', async () => {
  const {Store} = await import('./store'),
    {Worker} = await import('./worker');
  const dir = await mkdtemp(tmpdir() + '/n6-worker-limit-'),
    store = new Store(dir);
  let calls = 0,
    now = 100;
  try {
    const job = store.enqueue({text: 'Hello'}, 'media-limit', 10000);
    const worker = new Worker(
      store,
      {
        call: async () => {
          calls++;
          return {structuredContent: {audio_url: 'https://audio.test/large.wav'}};
        },
      } as any,
      async () => new Response(new Uint8Array(1), {headers: {'Content-Length': '999999999'}}),
      () => now,
    );
    await worker.tick();
    expect(store.job(job.id).status).toBe('downloading');
    expect(store.job(job.id).result).toContain('large.wav');
    now += 1000;
    await worker.tick();
    expect(calls).toBe(1);
    expect(store.job(job.id).status).toBe('downloading');
    expect(store.job(job.id).retry_count).toBe(2);
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('atomic downloads preserve completed bytes through failure and verify ordered success', async () => {
  const dir = await mkdtemp(tmpdir() + '/n6-safe-download-'),
    path = dir + '/paid.download';
  try {
    await Bun.write(path, new Uint8Array([1, 2, 3]));
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([4, 5]));
      },
      pull(c) {
        c.error(new Error('Connection lost'));
      },
    });
    await expect(downloadMedia(new Response(broken), path)).rejects.toThrow();
    expect(new Uint8Array(await Bun.file(path).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect((await readdir(dir)).filter(p => p.includes('partial'))).toEqual([]);
    const chunks = [new Uint8Array([4, 5]), new Uint8Array([6]), new Uint8Array([7, 8, 9])];
    expect(
      await downloadMedia(
        new Response(
          new ReadableStream({
            start(c) {
              for (const a of chunks) c.enqueue(a);
              c.close();
            },
          }),
        ),
        path,
      ),
    ).toBe(6);
    expect(new Uint8Array(await Bun.file(path).arrayBuffer())).toEqual(new Uint8Array([4, 5, 6, 7, 8, 9]));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
test('processing recovery reads the completed paid artifact without fetching an expired URL', async () => {
  const dir = await mkdtemp(tmpdir() + '/n6-safe-worker-'),
    store = new Store(dir);
  let fetches = 0,
    paid = 0,
    now = 100;
  try {
    const job = store.enqueue({text: 'Hello'}, 'retained-paid', 10000),
      path = dir + '/' + job.id + '.download';
    const worker = new Worker(
      store,
      {
        call: async () => {
          paid++;
          return {structuredContent: {audio_url: 'https://fixture.invalid/paid.wav'}};
        },
      } as any,
      async () => {
        fetches++;
        return new Response(await Bun.file('studio/assets/trial.wav').arrayBuffer());
      },
      () => now,
    );
    worker.processAudio = async () => {
      throw new Error('Analysis timeout after successful download');
    };
    await worker.tick();
    expect(store.job(job.id).status).toBe('downloading');
    expect(fetches).toBe(1);
    expect(await Bun.file(path).exists()).toBe(true);
    expect(new Uint8Array(await Bun.file(path).arrayBuffer())).toEqual(
      new Uint8Array(await Bun.file('studio/assets/trial.wav').arrayBuffer()),
    );
    now += 10000;
    const recovered = new Worker(
      store,
      {
        call: async () => {
          paid++;
          throw new Error('No resubmission');
        },
      } as any,
      async () => {
        fetches++;
        throw new Error('Expired URL must never be fetched');
      },
      () => now,
    );
    await recovered.tick();
    expect(store.job(job.id).status).toBe('succeeded');
    expect(fetches).toBe(1);
    expect(paid).toBe(1);
    expect(await Bun.file(path).exists()).toBe(false);
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
