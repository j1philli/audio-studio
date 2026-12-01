// Round 6 #4: audit_episode_audio flags a music loop join spliced under 1 s while a line plays, with a ready
// crossfade operation, read from the audited source's own layout.
import {afterAll, expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AudioAudits, loopSeamFindings} from './audio-audit';
import {Store} from './store';
import {episodeProject} from '../studio/episode-project';
import {crossfadeClips} from '../studio/mix-edits';
import {planScript} from '../studio/script';
import type {Project} from '../studio/model';

const BED = '20000000-0000-4000-8000-000000000001',
  cast = [{name: 'Josh', voiceId: 'josh', personality: ''}];
/** A 30 s loop region of a `duration`-second bed under five 25 s lines (pause 0.3 s): seams land mid-line. */
function project(settings = '', extra: Record<string, unknown> = {}, duration = 300): Project {
  const library = [{id: BED, title: 'Last and First Light', duration}],
    script = [
      `[MUSIC: Last and First Light | bed start | out 0:30${settings}]`,
      ...Array.from({length: 5}, (_, i) => `Josh: Line ${70 + i}.`),
    ],
    plan = planScript(script.join('\n'), cast, {library});
  expect(plan.issues).toEqual([]);
  return episodeProject({
    id: '10000000-0000-4000-8000-000000000001',
    status: 'ready_for_review',
    title: 'Jace 3',
    show: {id: '10000000-0000-4000-8000-000000000002', name: 'MTG Lore'},
    pause: 0.3,
    lines: plan.lines.map((l, i) => ({
      ...l,
      id: `L${70 + i}`,
      jobId: `10000000-0000-4000-8000-00000000010${i}`,
      originalJobId: `10000000-0000-4000-8000-00000000010${i}`,
      project: {duration: 25, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: [
      {
        id: BED,
        src: `app:/data/recordings/${BED}.wav`,
        duration,
        peaks: [0.1],
        credit: {
          id: BED,
          catalog: 'owner',
          title: 'Last and First Light',
          creator: 'Owner',
          source: '',
          license: 'Owned',
          licenseVersion: '',
          licenseURL: '',
          attribution: '',
          retrieved: 1,
          ownerLicense: {licensor: 'Owner', name: 'Owned', type: 'owned', excerpt: 'Podcast use.'},
        },
      },
    ],
    ...extra,
  });
}

test('an existing layout’s 0.25 s loop joins under lines are flagged with a ready 6 s crossfade', () => {
  const legacy = project(),
    pieces = legacy.segments.filter(s => s.role === 'music'),
    findings = loopSeamFindings(legacy);
  // 126.2 s of speech over a 30 s region: four joins at 29.75, 59.5, 89.25 and 119, each under a line.
  expect(pieces).toHaveLength(5);
  expect(findings.map(f => [f.kind, f.severity, f.start])).toEqual([
    ['loop_seam_under_speech', 'medium', 29.75],
    ['loop_seam_under_speech', 'medium', 59.5],
    ['loop_seam_under_speech', 'medium', 89.25],
    ['loop_seam_under_speech', 'medium', 119],
  ]);
  expect(findings[0].op).toEqual({kind: 'crossfade', from: pieces[0].id, to: pieces[1].id, seconds: 6});
  expect(findings[0].label).toContain('line L71');
  expect(findings[0].end).toBe(30);
  // The op is what propose_sync_edits applies: afterwards that join is a 6 s equal-power crossfade, not a seam.
  const fixed = crossfadeClips(legacy, pieces[0].id, pieces[1].id, 6);
  expect(loopSeamFindings(fixed).map(f => f.start)).toEqual([59.5, 89.25, 119]);
  expect(fixed.segments.find(s => s.id === pieces[1].id)!.mix).toMatchObject({fadeIn: 6, curveIn: 'equal-power'});
});

test('new layouts, long splices, butted loops and joins in a gap are not flagged; a cramped source has no op', () => {
  // loopLayout 2 crossfades a 30 s region over 4 s: no join under 1 s.
  expect(loopSeamFindings(project('', {loopLayout: 2}))).toEqual([]);
  expect(loopSeamFindings(project(' | loop xfade 1'))).toEqual([]);
  expect(loopSeamFindings(project(' | loop xfade 0'))).toEqual([]);
  // A bed that is only its 30 s region has no audio past the join to crossfade from.
  const cramped = loopSeamFindings(project('', {}, 30));
  expect(cramped.length).toBe(4);
  for (const f of cramped) expect(f.op).toBeNull();
});

const dir = mkdtempSync(join(tmpdir(), 'studio-loop-audit-'));
const store = new Store(dir);
afterAll(() => {
  store.db.close();
  rmSync(dir, {recursive: true, force: true});
});

test('the audit view adds loop seams from the audited source, also to audits checked before round 6', () => {
  const legacy = project(),
    asked: [string, string | null][] = [];
  const renders = {
    info: (id: string) => ({id, key: 'k1', episode: 'ep-1', version: 'v1', status: 'succeeded', path: null, plan: {}}),
    sourceProject: (episode: string, version: string | null) => {
      asked.push([episode, version]);
      return legacy;
    },
  };
  const audits = new AudioAudits({store, renders: renders as any});
  // A stored pre-round-6 result: its counts have no loop_seam_under_speech key.
  const result = {
    duration: 126.2,
    findings: [{kind: 'click', severity: 'low', start: 3, end: 3, label: 'Click · a sudden jump in the waveform'}],
    counts: {duplicate: 0, click: 1, crackle: 0, clipping: 0, dropout: 0, silence_gap: 0, edge_silence: 0},
    truncated: false,
    measurement: '',
  };
  store.db
    .query('INSERT INTO audio_audits VALUES (?,?,?,?,?,?,?,?,?)')
    .run('k1', 'r1', 'ep-1', 'v1', 'checked', JSON.stringify(result), null, 1, 2);
  const view = audits.latest('ep-1')!;
  expect(asked).toEqual([['ep-1', 'v1']]);
  expect(view.counts).toMatchObject({click: 1, loop_seam_under_speech: 4});
  expect(view.findings.map(f => f.kind)).toEqual(['click', ...Array(4).fill('loop_seam_under_speech')]);
  expect(view.findings[1]).toMatchObject({op: {kind: 'crossfade', seconds: 6}});
  expect(view.next).toContain('propose_sync_edits');
});
