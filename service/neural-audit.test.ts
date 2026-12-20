import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadEnv} from './env';
import {NeuralAudit} from './neural-audit';

test('neural config requires both local paths and bounded CPU threads', () => {
  expect(loadEnv({}).aadd).toBeUndefined();
  expect(() => loadEnv({AADD_MODEL_DIR: '/models'})).toThrow();
  expect(() => loadEnv({AADD_PYTHON: 'python3'})).toThrow();
  expect(() => loadEnv({AADD_THREADS: '0'})).toThrow();
  expect(loadEnv({AADD_MODEL_DIR: '/models', AADD_PYTHON: 'python3'}).aadd?.threads).toBe(2);
});

test('private worker serializes PCM requests, stays warm and recovers after a malformed reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aadd-protocol-'));
  const python = join(dir, 'worker');
  // Stand-in for Python with no model dependencies. Validate binary framing and request order.
  writeFileSync(
    python,
    [
      '#!/usr/bin/env python3',
      'import json, sys',
      'stream = sys.stdin.buffer',
      'seen = 0',
      'while True:',
      '    header = json.loads(stream.readline())',
      '    pcm = stream.read(header["frames"] * 4)',
      '    assert pcm == bytes([int(header["episode"])]) * 176400',
      '    if header["episode"] == "0":',
      '        print("invalid", flush=True)',
      '        continue',
      '    print(json.dumps(dict(hits=seen,misses=1,events=[],scoresSha256="a"*64)),flush=True)',
      '    seen += 1',
    ].join('\n'),
    {mode: 0o700},
  );
  const worker = new NeuralAudit({python, dir, threads: 1});
  const check = (id: number) =>
    worker.run(String(id), async stream => {
      await stream.start(44100);
      await stream.push(new Uint8Array(176400).fill(id));
      return stream.finish();
    });
  try {
    const pair = await Promise.all([check(1), check(2)]);
    expect(pair.map(x => x.hits)).toEqual([0, 1]);
    await expect(check(0)).rejects.toMatchObject({code: 'neural_unavailable'});
    expect((await check(3)).hits).toBe(0);
  } finally {
    await worker.stop();
    rmSync(dir, {recursive: true, force: true});
  }
});
