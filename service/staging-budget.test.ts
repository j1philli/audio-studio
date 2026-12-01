/**
 * Real-size staging data (a copy of a long episode's files, kept in .tools/staging/jace3-phone and never committed):
 * the notes import into the database unchanged, and after the first load a note action reads none of the episode
 * document and writes only the rows it changed (docs/STATE-ARCHITECTURE.md). Skipped where the copy is absent.
 */
import {test, expect} from 'bun:test';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {answer} from '../studio/app';
import {withoutHeardBreaks} from '../studio/review-audio';
import {storedPacked, storedReviews} from './testing/stored-reviews';
import {database} from '../studio/db';

const DIR = '.tools/staging/jace3-phone';
const staged = existsSync(DIR + '/review.json') && existsSync(DIR + '/project.json');

function device() {
  const files = new Map<string, Uint8Array>();
  for (const f of readdirSync(DIR))
    if (f.endsWith('.json')) files.set('app:/data/' + f, new Uint8Array(readFileSync(DIR + '/' + f)));
  const io = {read: new Map<string, number>(), written: new Map<string, number>()};
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
        io.read.set(p, (io.read.get(p) ?? 0) + b.length);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        io.written.set(p, (io.written.get(p) ?? 0) + b.length);
        files.set(p, b.slice());
      },
      rename: async (a: string, b: string) => {
        files.set(b, files.get(a)!);
        files.delete(a);
      },
      rm: async (p: string) => void files.delete(p),
      // The recordings themselves are not staged: each stands present, as on the device that made the copy.
      stat: async (p: string) => ({size: files.get(p)?.length ?? (p.endsWith('.wav') ? 1 : 0)}),
    },
  } as any;
  const store = {get: async () => '', set: async () => {}} as any,
    call = (n: string, a: unknown[]) => answer(n as any, a as any, store, storage, {available: false} as any) as any;
  return {files, io, storage, call};
}

test.skipIf(!staged)('the long episode’s notes import into the database exactly as they were', async () => {
  const d = device(),
    original = JSON.parse(readFileSync(DIR + '/review.json', 'utf8'));
  for (const review of Object.values(original.projects)) withoutHeardBreaks(review);
  const imported = await storedReviews(d.storage);
  expect(Object.keys(imported.projects).sort()).toEqual(Object.keys(original.projects).sort());
  for (const [source, review] of Object.entries<any>(original.projects))
    expect(imported.projects[source]).toEqual({...review, receipts: review.receipts ?? []});
  // The legacy file is kept beside the database as a backup.
  expect(d.files.has('app:/data/review.json.migrated')).toBe(true);
  expect(d.files.has('app:/data/review.json')).toBe(false);
});

test.skipIf(!staged)(
  'after the first load, note actions read none of the episode document',
  async () => {
    const d = device(),
      project = await d.call('project', []);
    await d.call('workspace', [false]);
    d.io.read.clear();
    d.io.written.clear();
    const mark = await d.call('captureNote', [project.src, project.revision, 100, 0, 0, 'fix', true, false, '', '']);
    expect(mark.ok).toBe(true);
    const id = (await d.call('workspace', [false])).markers.at(-1).id;
    expect((await d.call('setMarkerComment', [project.src, id, 'Vraska', 1])).ok).toBe(true);
    expect((await d.call('deleteNote', [project.src, id])).ok).toBe(true);
    expect((await d.call('undoNoteDelete', [project.src])).ok).toBe(true);
    await d.call('workspace', [false]);
    expect(d.io.read.get('app:/data/project.json') ?? 0).toBe(0);
    expect(d.io.written.get('app:/data/project.json') ?? 0).toBe(0);
    expect(d.io.written.get('app:/data/review.json') ?? 0).toBe(0);
  },
  30000,
);

test.skipIf(!staged)(
  'the long episode’s document imports exactly, and an edit writes a few rows of it',
  async () => {
    const d = device(),
      original = JSON.parse(readFileSync(DIR + '/project.json', 'utf8'));
    expect(await storedPacked(d.storage)).toEqual(original);
    expect(d.files.has('app:/data/project.json.migrated')).toBe(true);
    const project = await d.call('project', []);
    await d.call('workspace', [false]);
    const db = await database(d.storage),
      transaction = db.transaction.bind(db);
    let statements = 0,
      bytes = 0;
    db.transaction = async (commands, options) => {
      statements += commands.length;
      for (const c of commands) bytes += JSON.stringify(c.params ?? []).length;
      return transaction(commands, options);
    };
    const clip = (await d.call('workspace', [false])).clips[0].id;
    expect((await d.call('setGain', [project.src, clip, 0.5])).error).toBe('');
    expect((await d.call('project', [])).revision).toBe(project.revision + 1);
    // The whole document is about 2.9 MB; an edit writes its new state and the few entries that changed.
    expect(statements).toBeLessThan(12);
    expect(bytes).toBeLessThan(64 * 1024);
  },
  30000,
);
