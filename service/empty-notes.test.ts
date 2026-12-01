/**
 * Round 6 #6: empty review notes. Josh's v4 listen left 103 notes, 20 of them without a comment, most in two
 * bursts of taps: ids 70–80 around 40:35 on L80, and ids 12–15 on L12. Agents see each note's `empty`, whole-
 * episode `counts` and the `emptyClusters` (empty notes within 3 s of each other on one line), and may read the
 * commented notes only (`commentedOnly`, filtered before paging; the counts stay whole-episode).
 */
import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview, type Marker} from '../studio/review';

const L80 = Array.from({length: 11}, (_, i) => 70 + i),
  L12 = [12, 13, 14, 15],
  // Empty notes alone on their lines (63 is whitespace only), each more than 3 s from any other on its line.
  lone = [30, 41, 52, 63, 90];
/** Where each note lands: the bursts on L80 and L12, everything else spread out at 20 s a note. */
function place(id: number) {
  if (L80.includes(id)) return {line: '80', at: 2435 + (id - 70) * 0.25};
  if (L12.includes(id)) return {line: '12', at: 300 + (id - 12) * 0.5};
  return {line: String(id), at: id * 20};
}
/** The v4 listen's 103 notes, heard at `revision` of the snapshot's document. */
function v4Notes(revision: number): Marker[] {
  const empty = new Set([...L80, ...L12, ...lone]);
  const notes: Marker[] = Array.from({length: 103}, (_, i) => {
    const id = i + 1,
      {line, at} = place(id);
    return {
      id: String(id),
      entityId: `entity-${id}`,
      at,
      end: at,
      kind: 'fix',
      comment: empty.has(id) ? (id === 63 ? '  ' : '') : `Note ${id}: the pause here drags`,
      version: 1,
      deleted: false,
      anchor: {
        revision,
        references: [
          {
            clipId: line,
            // Every reference names the snapshot's one recording; the clip id is the line.
            assetId: 'original',
            src: 'assets/trial.wav',
            sourceStart: 0,
            sourceEnd: 0,
            speaker: 'Maya',
            text: `Line ${line}`,
            jobId: '',
          },
        ],
      },
    };
  });
  // A dismissed empty note: a tombstone, not counted.
  notes.push({...notes[0], id: '104', entityId: 'entity-104', comment: '', deleted: true, version: 2});
  return notes;
}
const expectedCounts = {total: 103, commented: 83, empty: 20};
const expectedClusters = [
  {lineId: '12', at: 300, end: 301.5, count: 4, ids: ['12', '13', '14', '15']},
  {lineId: '80', at: 2435, end: 2437.5, count: 11, ids: L80.map(String)},
];

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'empty-notes-')),
    app = createService({dir, token: 'empty-notes', providerKeys: {}});
  const show = app.production.saveShow({name: 'Jace', cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'v4', showId: show.id, title: 'Jace 3', script: 'Maya: Hello.'}),
    base = makeProject(),
    d = base.assets[0].duration,
    // One clip per script line ('1'…'103'), each playing the trial recording, so every note's line is a clip.
    lines = [...new Set(Array.from({length: 103}, (_, i) => place(i + 1).line))],
    p = {
      ...base,
      src: 'episode:' + ep.id,
      duration: lines.length * d,
      segments: lines.map((id, k) => ({
        id,
        speaker: 'Maya',
        text: `Line ${id}`,
        start: k * d,
        end: (k + 1) * d,
        gain: 1,
        assetId: 'original',
        sourceStart: 0,
        sourceEnd: d,
      })),
    },
    file = join(dir, 'input.wav');
  await Bun.write(file, Bun.file('studio/assets/trial.wav'));
  const audio = await app.sync.audio.registerFile(file, p.assets[0].duration),
    notes = v4Notes(p.revision);
  const version = app.sync.versions.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'v4-listen',
      label: 'Listen rev 5',
      base: null,
      snapshot: {
        format: 1,
        document: packDocument(openDocument(p)),
        review: {...emptyReview(), markers: notes, deletedOrder: ['104']},
        media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
      },
    },
    false,
  ).version;
  // The same notes as the phone delivered them (episode feedback, GET /notes).
  app.production.feedback(ep.id, {clientId: 'phone', revision: 5, notes});
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'empty-notes'})) as any;
  return {
    app,
    ep,
    version,
    revision: p.revision,
    call,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      await rm(dir, {recursive: true, force: true});
    },
  };
}

test('get_sync_version marks empty notes, counts and clusters them, and pages the commented ones', async () => {
  const f = await fixture();
  try {
    const all = (await f.call('get_sync_version', {version: f.version, limit: 100})).structuredContent;
    expect(all.counts).toEqual(expectedCounts);
    expect(all.emptyClusters).toEqual(expectedClusters);
    expect(all.noteCount).toBe(104);
    expect(all.notes.find((n: any) => n.id === '63')).toMatchObject({empty: true, lineId: '63'});
    expect(all.notes.find((n: any) => n.id === '64')).toMatchObject({empty: false, lineId: '64'});
    expect(all.notes.filter((n: any) => n.empty)).toHaveLength(20);
    // The tombstone (104, on the next page) has no comment either: `empty` describes the comment, `counts` the
    // live notes.
    const rest = (await f.call('get_sync_version', {version: f.version, limit: 100, cursor: all.nextCursor}))
      .structuredContent;
    expect(rest.notes.map((n: any) => [n.id, n.deleted, n.empty])).toEqual([
      ['101', false, false],
      ['102', false, false],
      ['103', false, false],
      ['104', true, true],
    ]);
    expect(rest.counts).toEqual(expectedCounts);

    // commentedOnly filters before paging: 83 commented notes in pages of 50, counts unchanged.
    const first = (await f.call('get_sync_version', {version: f.version, limit: 50, commentedOnly: true}))
      .structuredContent;
    expect(first.notes).toHaveLength(50);
    expect(first.notes.every((n: any) => !n.empty)).toBe(true);
    expect(first.noteCount).toBe(83);
    expect(first.notesHasMore).toBe(true);
    expect(first.counts).toEqual(expectedCounts);
    expect(first.emptyClusters).toEqual(expectedClusters);
    expect(first.nextCursor).not.toBeNull();
    // The cursor keeps the filter, so the next page carries on through the commented notes.
    const second = (await f.call('get_sync_version', {version: f.version, limit: 50, cursor: first.nextCursor}))
      .structuredContent;
    expect(second.notes).toHaveLength(33);
    expect(second.notes.every((n: any) => !n.empty)).toBe(true);
    expect(second.notesHasMore).toBe(false);
    expect([...first.notes, ...second.notes].map((n: any) => n.id)).not.toContain('70');
    expect(new Set([...first.notes, ...second.notes].map((n: any) => n.id)).size).toBe(83);
    const conflicting = await f.call('get_sync_version', {
      version: f.version,
      limit: 50,
      cursor: first.nextCursor,
      commentedOnly: false,
    });
    expect(conflicting.isError).toBe(true);
  } finally {
    await f.close();
  }
});

test('get_episode feedback carries empty, counts and clusters, and commentedOnly drops the empty notes', async () => {
  const f = await fixture();
  try {
    const all = (await f.call('get_episode', {episodeId: f.ep.id})).structuredContent;
    expect(all.feedback).toHaveLength(104);
    expect(all.feedback.filter((n: any) => n.empty)).toHaveLength(21);
    expect(all.feedbackCounts).toEqual(expectedCounts);
    expect(all.feedbackEmptyClusters).toEqual(expectedClusters);
    const commented = (await f.call('get_episode', {episodeId: f.ep.id, commentedOnly: true})).structuredContent;
    expect(commented.feedback).toHaveLength(83);
    expect(commented.feedback.some((n: any) => n.empty)).toBe(false);
    expect(commented.feedbackCounts).toEqual(expectedCounts);
    expect(commented.feedbackEmptyClusters).toEqual(expectedClusters);
  } finally {
    await f.close();
  }
});

test('GET /notes keeps every note for the devices and adds empty, counts and clusters for agents', async () => {
  const f = await fixture();
  try {
    const all = f.app.production.episodeNotes(f.ep.id);
    // Filtering never changes what syncs: the devices' read still has all 104, tombstone included.
    expect(all.notes).toHaveLength(104);
    expect(all.notes.filter(n => n.empty)).toHaveLength(21);
    expect(all.counts).toEqual(expectedCounts);
    expect(all.emptyClusters).toEqual(expectedClusters.map(c => ({...c, ids: c.ids.map(id => `entity-${id}`)})));
    const commented = f.app.production.episodeNotes(f.ep.id, {commentedOnly: true});
    expect(commented.notes).toHaveLength(83);
    expect(commented.counts).toEqual(expectedCounts);
    expect(commented.seq).toBe(all.seq);

    // A late comment on an empty note reaches the commented read.
    const late = v4Notes(f.revision).find(n => n.id === '75')!;
    f.app.production.feedback(f.ep.id, {
      clientId: 'mac',
      revision: 5,
      notes: [{...late, comment: 'Something is off near 40:35', version: 2}],
    });
    const after = f.app.production.episodeNotes(f.ep.id, {commentedOnly: true});
    expect(after.notes.map(n => n.entityId)).toContain('entity-75');
    expect(after.counts).toEqual({total: 103, commented: 84, empty: 19});
    expect(after.emptyClusters.find(c => c.lineId === '80')).toMatchObject({count: 10});
  } finally {
    await f.close();
  }
});
