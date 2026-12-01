import {test, expect} from 'bun:test';
import {makeProject, openDocument, commit, editTiming, currentProject} from '../model';
import {packDocument, unpackDocument} from '../document-codec';
test('rounded trim edges derive a consistent timeline length with archive tolerance left over', () => {
  let doc = openDocument(makeProject());
  for (let i = 0; i < 100; i++) {
    const start = (i % 5) / 44100 + 0.49 / 44100,
      sourceStart = (i % 7) / 44100 + 0.51 / 44100,
      sourceEnd = 4 + (i % 11) / 44100 + 0.49 / 44100;
    doc = commit(doc, editTiming(currentProject(doc), '1', start, sourceStart, sourceEnd), 'Precise trim');
    const c = currentProject(doc).segments[0];
    expect(Math.abs(c.end - c.start - (c.sourceEnd - c.sourceStart))).toBeLessThan(1 / 44100);
  }
  const restored = unpackDocument(packDocument(doc));
  expect(restored.states.length).toBe(doc.states.length);
  expect(currentProject(restored)).toEqual(currentProject(doc));
});
test('the accepted source-edge allowance is clamped before rounding rather than corrupting the archive', () => {
  const p = makeProject(),
    duration = p.assets[0].duration,
    next = editTiming(p, '1', 0, duration - 1, duration + 0.00009),
    doc = commit(openDocument(p), next, 'At recording edge');
  expect(next.segments[0].sourceEnd).toBeLessThanOrEqual(duration + 0.5 / 44100);
  expect(() => unpackDocument(packDocument(doc))).not.toThrow();
});
