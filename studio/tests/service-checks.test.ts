// W12: the service's line checks and mix audit become Review rows placed on the clips that play them.
import {test, expect} from 'bun:test';
import {makeProject, type Project} from '../model';
import {serviceCheckView} from '../quality';

const job = 'a1b2c3d4-0000-4000-8000-000000000001';
function project(): Project {
  const base = makeProject();
  return {
    ...base,
    src: 'episode:e',
    assets: [...base.assets, {id: 'take', src: `app:/data/${job}.wav`, duration: 10, bins: []}],
    segments: [
      ...base.segments,
      {...base.segments[0], id: 'line-2', start: 20, end: 26, assetId: 'take', sourceStart: 1, sourceEnd: 7},
    ],
  };
}

test('flagged lines come first, on their take’s clip at the first timed finding; audit findings follow', () => {
  const view = serviceCheckView(project(), {
    lines: {
      recognizer: {available: true, name: 'whisper.cpp/base.en-q5_1'},
      checked: 3,
      pending: 0,
      lines: [
        {lineId: '1', speaker: 'Maya', jobId: '', verdict: 'ok', summary: 'Matches the script', findings: []},
        {
          lineId: '2',
          speaker: 'Eli',
          jobId: job,
          verdict: 'fail',
          summary: 'Needs a listen · tag read aloud: slow',
          findings: [{at: null}, {at: 3.5}],
        },
        {lineId: '3', speaker: 'Maya', jobId: 'gone', verdict: 'warn', summary: 'Minor differences', findings: []},
      ],
    },
    audit: {
      status: 'checked',
      findings: [
        {kind: 'click', severity: 'low', start: 2, end: 2, label: 'Click · a sudden jump in the waveform'},
        {kind: 'duplicate', severity: 'high', start: 21, end: 21.8, label: '0.8 s of speech heard again at 21.8 s'},
      ],
    },
  });
  expect(view.lineSummary).toBe('Lines: 3 of 3 checked · 2 to listen to');
  expect(view.auditSummary).toBe('Mix audit: 2 findings');
  expect(view.rows.map(r => [r.id, r.severity, r.clipId, r.start])).toEqual([
    ['line:2', 'high', 'line-2', 22.5],
    ['line:3', 'medium', '', 0],
    ['audit:0', 'high', project().segments.find(s => s.start <= 21 && s.end > 21)!.id, 21],
    ['audit:1', 'low', project().segments.find(s => s.start <= 2 && s.end > 2)!.id, 2],
  ]);
  expect(view.rows[0].detail).toBe('0:22.5 · Needs a listen · tag read aloud: slow');
  expect(view.rows[2].detail).toBe('0:21.0–0:21.8 · high');
});

test('nothing to show without checks; an unchecked audit adds no rows', () => {
  const view = serviceCheckView(project(), {
    lines: {recognizer: {available: false}, checked: 0, lines: []},
    audit: {status: 'running'},
  });
  expect(view).toEqual({available: false, lineSummary: '', auditSummary: '', rows: [], nameSummary: '', nameRows: []});
});

test('R3: show names become playable rows on the take’s clip, 0.3 s either side, grouped by term', () => {
  const view = serviceCheckView(project(), {
    lines: {
      recognizer: {available: true},
      checked: 1,
      lines: [
        {
          lineId: '2',
          speaker: 'Eli',
          jobId: job,
          verdict: 'warn',
          summary: 'Minor differences',
          findings: [],
          names: [
            {term: 'Ugin', heard: 'ojin', promptedHeard: 'ugin', flag: 'listen', start: 4, end: 4.4},
            {
              term: 'Jace Beleren',
              heard: 'jace balloon',
              promptedHeard: 'jace balloon',
              flag: 'mismatch',
              start: 1.1,
              end: 2,
            },
            {term: 'Ugin', heard: 'ugin', promptedHeard: 'ugin', flag: 'heard', start: 6.9, end: 7.2},
            {term: 'Ugin', heard: '', flag: 'mismatch', start: null, end: null},
          ],
        },
      ],
    },
    audit: null,
  });
  // The clip plays take seconds 1–7 at timeline 20–26: take second t sits at 19 + t (clamped to the clip).
  expect(view.nameRows.map(r => [r.title, r.severity, r.clipId, r.start, r.end])).toEqual([
    ['Jace Beleren · heard “jace balloon”', 'high', 'line-2', 20, 21.3],
    ['Ugin · heard “ugin”', 'medium', 'line-2', 22.7, 23.7],
    ['Ugin · heard “ugin”', 'low', 'line-2', 25.6, 26],
  ]);
  expect(view.nameRows[0].detail).toBe('0:20.0 · Eli · Heard as another word');
  expect(view.nameSummary).toBe('Names: 3 occurrences of 2 terms · 1 heard as another word');
});
