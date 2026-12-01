import {test, expect} from 'bun:test';
import {compareTranscript, words} from '../transcript-compare';
test('formatting is ignored while actual missing, inserted and changed words remain reviewable', async () => {
  expect((await compareTranscript('Hello, WORLD! “It’s” fine.', "hello world it's fine")).errors).toBe(0);
  const r = await compareTranscript('We make good audio today.', 'We create audio today again.');
  expect(r.aligned).toBe(true);
  expect(r.errors).toBe(3);
  expect(r.errorRate).toBe(0.6);
  expect(r.differences.map(d => d.kind).sort()).toEqual(['insert', 'omit', 'replace']);
});
test('only actual returned transcript intervals are attached to differences', async () => {
  const r = await compareTranscript('Hello Maya.', [
    {text: 'Hello', start: 0, end: 0.3},
    {text: 'Eli', start: 0.4, end: 0.6},
  ]);
  expect(r.differences).toEqual([
    {kind: 'replace', scriptIndex: 1, transcriptIndex: 1, expected: 'Maya', actual: 'Eli', start: 0.4, end: 0.6},
  ]);
  const plain = await compareTranscript('Hello Maya.', 'Hello Eli.');
  expect(plain.differences[0].start).toBeUndefined();
  expect(words('日本語 café déjà-vu').map(w => w.text)).toEqual(['日本語', 'café', 'déjà', 'vu']);
});
test('empty and completely different text never produce fabricated successful verification', async () => {
  expect((await compareTranscript('', '')).agreement).toBe(1);
  expect((await compareTranscript('hello', '')).differences[0].kind).toBe('omit');
  expect((await compareTranscript('', 'hello')).differences[0].kind).toBe('insert');
  const bad = await compareTranscript('one two three four five', 'six seven eight nine ten', {maxErrors: 2});
  expect(bad.aligned).toBe(false);
  expect(bad.agreement).toBe(0);
  expect(bad.differences).toEqual([]);
  expect((await compareTranscript('one', 'one two three', {maxErrors: 1})).aligned).toBe(false);
});
test('an hour-sized transcript uses a bounded band and yields during alignment', async () => {
  const script = Array.from({length: 9000}, (_, i) => 'word' + i),
    actual = [...script];
  actual[4500] = 'changed';
  actual.splice(5000, 1);
  actual.splice(6000, 0, 'extra');
  let yielded = 0;
  const r = await compareTranscript(script.join(' '), actual.join(' '), {
    yield: async () => {
      yielded++;
    },
  });
  expect(r.aligned).toBe(true);
  expect(r.errors).toBe(3);
  expect(yielded).toBeGreaterThan(100);
  expect(r.differences.map(d => d.kind).sort()).toEqual(['insert', 'omit', 'replace']);
});
test('a bounded alignment agrees with full edit distance on randomized small inputs', async () => {
  let seed = 17;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296,
    distance = (a: string[], b: string[]) => {
      let row = Array.from({length: b.length + 1}, (_, i) => i);
      for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++)
          next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1]));
        row = next;
      }
      return row[b.length];
    };
  for (let run = 0; run < 200; run++) {
    const a = Array.from({length: Math.floor(rand() * 15)}, () => String(Math.floor(rand() * 5))),
      b = Array.from({length: Math.floor(rand() * 15)}, () => String(Math.floor(rand() * 5))),
      expected = distance(a, b),
      r = await compareTranscript(a.join(' '), b.join(' '), {maxErrors: 5});
    expect(r.aligned).toBe(expected <= 5);
    if (r.aligned) expect(r.errors).toBe(expected);
  }
});

test('unspaced East Asian text reports character errors explicitly', async () => {
  const r = await compareTranscript('这是音频编辑器', '这是音频播放器');
  expect(r.unit).toBe('characters');
  expect(r.scriptTokens).toBe(7);
  expect(r.errors).toBe(2);
});
