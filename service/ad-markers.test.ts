/**
 * Round 6 #5: ad breaks and chapters as cloud edits. Marker operations in propose_sync_edits apply and revert
 * like any edit; get_sync_version measures markers and ad spacing on the version itself; a device that dropped a
 * markers-only change does not undo it. Fixtures only: no provider, no network.
 */
import {afterEach, expect, test} from 'bun:test';
import {currentProject, openDocument} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {markedFixture, markedProject} from './testing/marked-episode';
import {changeSummary} from '../studio/sync-summary';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
test('marker operations move, add and remove ad breaks and chapters, and revert like any edit', async () => {
  const f = await markedFixture(cleanups);
  // Move the break after line 3 (the middle of its pause), add a chapter at 0, remove the old chapter.
  const moved = await f.propose(f.seed, 'move-ad-1', [
    {kind: 'marker', id: 'ad-1', afterLine: 3},
    {kind: 'add_marker', type: 'chapter', label: 'Cold open', at: 0},
    {kind: 'remove_marker', id: 'chapter-1'},
    {kind: 'gain', clip: '2', gain: 0.5},
  ]);
  expect(moved.state).toBe('applied');
  const after = f.project(f.head());
  expect(after.markers).toEqual([
    {id: 'chapter-2', kind: 'chapter', at: 0, label: 'Cold open'},
    {id: 'ad-1', kind: 'ad_break', at: 17.416542, label: 'Mid-roll', gap: 0.5},
  ]);
  expect(after.segments.find(s => s.id === '2')!.gain).toBe(0.5);
  // The saved version is an ordinary document every app build reads: no operation, only the markers it left.
  expect(currentProject(unpackDocument(JSON.parse(JSON.stringify(packDocument(openDocument(after)))))).markers).toEqual(
    after.markers,
  );
  // What the owner's Versions card and arrival banner say.
  expect(changeSummary(f.project(f.seed), after)).toBe(
    '1 clip quieter · Ad break moved to 0:17 · Chapter added at 0:00 · Chapter removed',
  );
  // Through MCP: the marker operations are part of propose_sync_edits' schema; a bad one is refused there.
  const viaMcp = await f.call('propose_sync_edits', {
    baseVersion: f.head(),
    requestKey: 'mcp-add',
    label: 'Second break',
    operations: [{kind: 'add_marker', type: 'ad_break', label: 'Late', afterLine: 3}],
  });
  expect(viaMcp.isError).toBeFalsy();
  expect(f.project(f.head()).markers!.map(m => m.id)).toEqual(['chapter-2', 'ad-1', 'ad-2']);
  const both = await f.call('propose_sync_edits', {
    baseVersion: f.head(),
    requestKey: 'mcp-bad',
    label: 'Bad',
    operations: [{kind: 'marker', id: 'ad-1', at: 3, afterLine: 2}],
  });
  expect(both.isError).toBe(true);
  await f.propose(f.head(), 'drop-ad-2', [{kind: 'remove_marker', id: 'ad-2'}]);
  // A markers-only edit is a change; moving a break to where it is is not.
  const only = await f.propose(f.head(), 'nudge', [{kind: 'marker', id: 'ad-1', at: 17.5}]);
  expect(only.state).toBe('applied');
  expect(f.project(f.head()).markers!.find(m => m.id === 'ad-1')!.at).toBe(17.5);
  await expect(f.propose(f.head(), 'again', [{kind: 'marker', id: 'ad-1', at: 17.5}])).rejects.toThrow('no change');
  await expect(f.propose(f.head(), 'missing', [{kind: 'marker', id: 'ad-9', at: 3}])).rejects.toThrow('no marker ad-9');
  await expect(f.propose(f.head(), 'last', [{kind: 'marker', id: 'ad-1', afterLine: 4}])).rejects.toThrow('afterLine');
  // Revert the first edit: its marker changes undo (the later nudge of ad-1 overlaps, so it is reported).
  const nudge = f.head(),
    revertNudge = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/revert`, {
      device: f.ownerDevice,
      requestKey: 'revert-nudge',
      expectedHead: nudge,
      version: only.version,
    });
  expect(revertNudge.body.reverted).toBe(true);
  expect(f.project(f.head()).markers!.find(m => m.id === 'ad-1')!.at).toBe(17.416542);
  const revertMove = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/revert`, {
    device: f.ownerDevice,
    requestKey: 'revert-move',
    expectedHead: f.head(),
    version: moved.version,
  });
  expect(revertMove.body.reverted).toBe(true);
  expect(f.project(f.head()).markers).toEqual(markedProjectMarkers());
  expect(f.project(f.head()).segments.find(s => s.id === '2')!.gain).toBe(1);
});
const markedProjectMarkers = () => markedProject('x').markers;

test('get_sync_version returns the markers and ad spacing measured on that version', async () => {
  const f = await markedFixture(cleanups);
  const read = (await f.call('get_sync_version', {version: f.seed})).structuredContent;
  expect(read.markers.map((m: any) => [m.id, m.at])).toEqual([
    ['ad-1', 11.506],
    ['chapter-1', 11.756],
  ]);
  expect(read.adSpacing.adSegments).toEqual([
    {start: 0, end: 11.506, minutes: 0.19},
    {start: 11.506, end: 22.286, minutes: 0.18},
  ]);
  // Under a 4-minute minimum both segments are short; the suggestion is a ready-to-send marker operation.
  expect(read.adSpacing.warnings[0].kind).toBe('ad_segment_too_short');
  expect(read.adSpacing.adPolicy).toEqual({maxSegmentMinutes: 12, minSegmentMinutes: 4, minTailMinutes: 3});
});

test('a device that dropped a markers-only change does not undo it on its next publication', async () => {
  const f = await markedFixture(cleanups);
  const moved = await f.propose(f.seed, 'move', [{kind: 'marker', id: 'ad-1', afterLine: 1}]);
  expect(moved.state).toBe('applied');
  const movedHead = f.head();
  // An app build before round 6 kept its own markers (the seed's) and edits a clip on top of the moved head.
  const stale = f.ownerEdit(
    'stale',
    p => ({...p, segments: p.segments.map(s => (s.id === '3' ? {...s, gain: 0.7} : s))}),
    movedHead,
    f.seed,
  );
  expect(stale.published).toBe(true);
  const head = f.head();
  expect(head).not.toBe(stale.version);
  expect(f.app.sync.versions.get(head).base).toBe(stale.version);
  const kept = f.project(head);
  expect(kept.markers).toEqual(f.project(movedHead).markers);
  expect(kept.segments.find(s => s.id === '3')!.gain).toBe(0.7);
  // A device's own new markers (matching no earlier version) stay.
  const fresh = f.ownerEdit('fresh', p => ({
    ...p,
    markers: [{id: 'ad-1', kind: 'ad_break', at: 2, label: 'Early'}],
  }));
  expect(f.head()).toBe(fresh.version);
});
