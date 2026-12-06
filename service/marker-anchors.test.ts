/**
 * Round 6 #5 phase 2: ad breaks and chapters held to their lines. The service keeps each marker's anchor (its
 * own table, never the project document) and recomputes `at` on every version it makes or takes, so any app
 * build reads current times. Fixtures only: no provider, no network.
 */
import {afterEach, expect, test} from 'bun:test';
import {currentProject, openDocument, type Project} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {anchorFor, resolveMarkers} from '../studio/markers';
import {rebaseGeneration} from '../studio/sync-rebase';
import {readMarkers} from './render-mix';
import {markedFixture, markedProject} from './testing/marked-episode';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
/** A marker's time to the millisecond (line ends are sample-rounded sums). */
const at = (p: Project, id: string) => Math.round(p.markers!.find(m => m.id === id)!.at * 1000) / 1000;
/** Every line from `from` on moved by `by` seconds (an app's ripple after a longer take, or a timing edit). */
const ripple = (p: Project, from: number, by: number): Project => ({
  ...p,
  duration: p.duration + by,
  segments: p.segments.map(s =>
    Number(s.id) === from
      ? {...s, end: s.end + by, sourceEnd: s.sourceEnd + by}
      : Number(s.id) > from
        ? {...s, start: s.start + by, end: s.end + by}
        : s,
  ),
});

test('anchors: a break follows the end of the line before it, a chapter the start of the line after it', () => {
  const p = markedProject('episode:00000000-0000-4000-8000-000000000005');
  expect(anchorFor(p, p.markers![0])).toMatchObject({clip: '2', edge: 'end'});
  expect(anchorFor(p, p.markers![0])!.offset).toBeCloseTo(0.25, 3);
  expect(anchorFor(p, p.markers![1])).toMatchObject({clip: '3', edge: 'start'});
  expect(anchorFor(p, p.markers![1])!.offset).toBeCloseTo(0, 3);
  const anchors = new Map(p.markers!.map(m => [m.id, anchorFor(p, m)!]));
  // Unchanged: the same project back.
  expect(resolveMarkers(p, anchors).project).toBe(p);
  // Line 1 a second longer (a retake), the rest rippled: both markers move a second.
  const longer = resolveMarkers(ripple(p, 1, 1), anchors).project;
  expect([at(longer, 'ad-1'), at(longer, 'chapter-1')]).toEqual([12.506, 12.756]);
  // A split line ends where its last piece ends.
  const split: Project = {
    ...p,
    segments: p.segments.flatMap(s =>
      s.id === '2'
        ? [
            {...s, end: 8, sourceEnd: 8},
            {...s, id: '9', start: 8, sourceStart: 8},
          ]
        : [s],
    ),
  };
  expect(resolveMarkers(split, anchors).project).toBe(split);
  // The retake carry-over (rebase), then anchors: each line its own recording, line 1 re-recorded a second longer.
  const own: Project = {
      ...p,
      assets: p.segments.map(c => ({
        id: 'a' + c.id,
        src: `app:/data/${c.id}.wav`,
        duration: c.end - c.start,
        bins: [],
      })),
      segments: p.segments.map(c => ({...c, assetId: 'a' + c.id, sourceStart: 0, sourceEnd: c.end - c.start})),
    },
    line1 = own.segments[0].end,
    generation: Project = {
      ...ripple(own, 1, 1),
      assets: [...own.assets, {id: 'retake', src: 'app:/data/retake.wav', duration: line1 + 1, bins: []}],
    };
  generation.segments = generation.segments.map(c =>
    c.id === '1' ? {...c, assetId: 'retake', sourceStart: 0, sourceEnd: line1 + 1} : c,
  );
  const rebased = rebaseGeneration(own, generation, own)!;
  expect(at(resolveMarkers(rebased, anchors).project, 'ad-1')).toBe(12.506);
});

test('a timing edit on the anchor line moves the marker; a removed line keeps its last time and is reported', async () => {
  const f = await markedFixture(cleanups),
    line2 = f.project(f.seed).segments.find(s => s.id === '2')!;
  // Line 2 a second later: the break after it follows; the chapter at line 3 stays.
  const later = await f.propose(f.seed, 'line-2-later', [
    {kind: 'timing', clip: '2', start: line2.start + 1, sourceStart: line2.sourceStart, sourceEnd: line2.sourceEnd},
  ]);
  expect(later.state).toBe('applied');
  expect([at(f.project(f.head()), 'ad-1'), at(f.project(f.head()), 'chapter-1')]).toEqual([12.506, 11.756]);
  // An explicit move is kept (the middle of the pause after line 1, now 4.936–6.436), and the break then follows
  // its new line.
  await f.propose(f.head(), 'after-1', [{kind: 'marker', id: 'ad-1', afterLine: 1}]);
  expect(at(f.project(f.head()), 'ad-1')).toBe(5.686);
  const line1 = f.project(f.head()).segments.find(s => s.id === '1')!;
  await f.propose(f.head(), 'trim-1', [
    {kind: 'timing', clip: '1', start: 0, sourceStart: line1.sourceStart, sourceEnd: line1.sourceEnd - 1},
  ]);
  expect(at(f.project(f.head()), 'ad-1')).toBe(4.686);
  // Remove line 1: the break keeps 4.686 and the reply names it.
  const removed = await f.propose(f.head(), 'remove-1', [{kind: 'remove', clip: '1'}]);
  expect(removed.markersUnresolved).toEqual(['ad-1']);
  expect(at(f.project(f.head()), 'ad-1')).toBe(4.686);
});

test('a longer retake adopted on an old app build moves the markers after it; player and export agree', async () => {
  const f = await markedFixture(cleanups);
  // The owner's device adopts a take of line 1 a second longer, rippling what follows; its markers stay put.
  const adopted = f.ownerEdit('longer-take', p => ripple(p, 1, 1));
  expect(adopted.published).toBe(true);
  const head = f.head();
  expect(f.app.sync.versions.get(head).base).toBe(adopted.version);
  const project = f.project(head);
  expect([at(project, 'ad-1'), at(project, 'chapter-1')]).toEqual([12.506, 12.756]);
  // The player (the app decoding the head's document) and the export (render's readMarkers) read the same times.
  const played = currentProject(unpackDocument(JSON.parse(JSON.stringify(packDocument(openDocument(project)))))),
    exported = readMarkers([project, f.app.production.episode(f.ep.id)], project.duration);
  expect(exported.adBreaks).toEqual(
    played.markers!.filter(m => m.kind === 'ad_break').map(m => ({at: m.at, label: m.label})),
  );
  expect(exported.chapters.map(c => c.start)).toEqual(played.markers!.filter(m => m.kind === 'chapter').map(m => m.at));
  expect(exported.adBreaks[0].at).toBe(12.506);
});

test('backfill repairs a head whose markers were left behind, from the generation layout', async () => {
  const f = await markedFixture(cleanups),
    seed = f.app.sync.versions.get(f.seed);
  // The generation as laid out (markers at their lines), recorded as the service records one.
  const generation = f.app.sync.versions.publish(
    {
      episode: f.ep.id,
      device: crypto.randomUUID(),
      requestKey: 'server-sync:generation:0:owner',
      base: f.seed,
      label: 'Generated performances 1',
      snapshot: seed.snapshot,
    },
    false,
    true,
  ).version;
  // Timing edits moved lines 2–4 two seconds later, and a hand-placed chapter sits at 1 s; the markers laid out
  // by the generation stayed where they were (stale). Generated episodes are not anchored until backfill.
  f.ownerEdit('stale', p => ({
    ...ripple(p, 1, 2),
    markers: [...p.markers!, {id: 'chapter-9', kind: 'chapter', at: 1, label: 'Hand placed'}],
  }));
  const stale = f.project(f.head());
  expect([at(stale, 'ad-1'), at(stale, 'chapter-1')]).toEqual([11.506, 11.756]);
  const result = f.app.sync.backfillMarkers(f.ep.id, generation);
  expect(result.markersRepaired.sort()).toEqual(['ad-1', 'chapter-1']);
  expect(result.markersUnresolved).toEqual([]);
  const repaired = f.project(f.head());
  expect([at(repaired, 'ad-1'), at(repaired, 'chapter-1'), at(repaired, 'chapter-9')]).toEqual([13.506, 13.756, 1]);
  expect(f.app.sync.versions.get(f.head()).label).toBe('Ad breaks and chapters follow their lines');
  // Anchored now: the next edit moves them with their lines.
  const line2 = repaired.segments.find(s => s.id === '2')!;
  await f.propose(f.head(), 'line-2', [
    {kind: 'timing', clip: '2', start: line2.start + 1, sourceStart: line2.sourceStart, sourceEnd: line2.sourceEnd},
  ]);
  expect(at(f.project(f.head()), 'ad-1')).toBe(14.506);
  // Again on the repaired head: nothing to repair. A head whose anchor line is gone is reported.
  expect(f.app.sync.backfillMarkers(f.ep.id, generation).markersRepaired).toEqual([]);
  await f.propose(f.head(), 'drop-2', [{kind: 'remove', clip: '2'}]);
  expect(f.app.sync.backfillMarkers(f.ep.id, generation).markersUnresolved).toEqual(['ad-1']);
});
