/**
 * R3a golden renders: Pod Bot's "Headroom" case. A generated episode's bed pumps in the 0.75 s pauses
 * between lines; a `duck` edit operation (hold 2, attack 0.3, release 1) on the whole Music lane, proposed
 * as a cloud branch, removes the pump. The service kernel renders it sample by sample exactly as the app
 * kernel computes it (`mixGain`). Nothing is regenerated: Fish is never called and no credits are used.
 */
import {test, expect, beforeAll, afterAll} from 'bun:test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {assets} from './env';
import {openDocument, renderSpec, type Project} from '../studio/model';
import {mixGain} from '../studio/mix-controls';
import {episodeProject} from '../studio/episode-project';
import {planScript} from '../studio/script';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {contextProject} from '../studio/proposals';

const RATE = 44100;
let fishCalls = 0;
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {type: 'object', required: ['text', 'voice_id'], properties: {text: {}, voice_id: {}}},
    },
  ],
  call: async () => {
    fishCalls++;
    throw new Error('These tests must never call Fish.');
  },
  begin: async () => {
    fishCalls++;
    throw new Error('offline');
  },
  finish: async () => {
    throw new Error('offline');
  },
};
const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const dir = mkdtempSync(join(tmpdir(), 'studio-duck-edit-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-duck-edit-fixtures-'));
const app = createService({
  dir,
  token: 'duck-edit-owner',
  origin: 'http://127.0.0.1:4319',
  fish: fish as any,
  providerKeys: {},
  providerTransport: offline,
  musicTransport: offline,
  musicDownload: offline,
  voiceUpload: offline,
});
app.worker.tick = async () => {};
app.provider.worker.tick = async () => {};
const owner = {owner: true, principal: null, requestId: 'duck-edit'};
const call = async (name: string, args: Record<string, unknown>) => (await app.registry.call(name, args, owner)) as any;

async function tone(name: string, expr: string, seconds: number) {
  const path = join(fixtures, name + '.wav');
  await runMedia([
    'ffmpeg',
    '-v',
    'error',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=exprs=${expr}:c=mono:s=${RATE}:d=${seconds}`,
    '-af',
    'pan=stereo|c0=c0|c1=c0',
    '-c:a',
    'pcm_s16le',
    '-fflags',
    '+bitexact',
    path,
  ]);
  const {duration} = JSON.parse(await runMedia(['python3', assets.audioMetadata, path]));
  return {path, duration: duration as number};
}
function wav(path: string) {
  const bytes = readFileSync(path),
    view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  while (at < bytes.length) {
    const id = bytes.toString('latin1', at, at + 4),
      size = view.getUint32(at + 4, true);
    if (id === 'data')
      return new Int16Array(bytes.buffer.slice(bytes.byteOffset + at + 8, bytes.byteOffset + at + 8 + size));
    at += 8 + size + (size % 2);
  }
  throw new Error('No data chunk.');
}
async function rendered(versionId: string) {
  const started = await call('render_episode_mix', {versionId, format: 'wav'});
  expect(started.isError).toBeUndefined();
  await app.renders.drain();
  const done = (await call('get_render', {renderId: started.structuredContent.renderId})).structuredContent;
  expect(done.status).toBe('succeeded');
  const response = await app.fetch(new Request(done.downloadUrl)),
    path = join(fixtures, `${done.renderId}.wav`);
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  return wav(path);
}

const BED = '50000000-0000-4000-8000-000000000001',
  uuid = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const credit = {
  id: BED,
  catalog: 'owner' as const,
  title: 'Bed',
  creator: 'House band',
  source: '',
  license: 'Library blanket',
  licenseVersion: '',
  licenseURL: '',
  attribution: 'Music by the House band',
  retrieved: 1,
  ownerLicense: {licensor: 'Label', name: 'Library blanket', type: 'library' as const, excerpt: 'Podcast use.'},
};
let fixture: {episode: string; project: Project; headroom: string};
beforeAll(async () => {
  const show = app.production.saveShow({name: 'Jace', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'duck-edit', showId: show.id, title: 'Jace 2', script: 'Maya: Hi.'});
  // DC sources: the voice at 0.2 and the bed at 0.1.
  const line = await tone('line', '0.2', 1),
    bed = await tone('bed', '0.1', 20);
  const plan = planScript(
    ['[MUSIC: Bed | bed start | gain 1 | fade 0]', 'Maya: One.', 'Maya: Two.', 'Maya: Three.', '[GAP 2]'].join('\n'),
    [{name: 'Maya', voiceId: 'maya', personality: ''}],
    {library: [{id: BED, title: 'Bed', duration: bed.duration}]},
  );
  expect(plan.issues).toEqual([]);
  // The default duck Pod Bot had at prepare: no hold, so the bed pumps between lines.
  const project = episodeProject({
    id: ep.id,
    status: 'ready_for_review',
    title: 'Jace 2',
    show: {id: show.id, name: show.name},
    pause: 0.75,
    duck: {floor: 0.2, attack: 0.2, release: 0.6},
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: line.duration, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: [{id: BED, src: `app:/data/recordings/${BED}.wav`, duration: bed.duration, peaks: [0.1], credit}],
  });
  const media: {src: string; hash: string; bytes: number; duration: number}[] = [];
  for (const asset of project.assets) {
    const file = asset.src.includes(BED) ? bed : line,
      registered = await app.sync.audio.registerFile(file.path, file.duration);
    media.push({src: asset.src, hash: registered.hash, bytes: registered.bytes, duration: registered.duration});
  }
  const published = app.sync.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'duck-edit-headroom',
      base: null,
      label: 'Headroom',
      snapshot: {format: 1, document: packDocument(openDocument(project)), review: emptyReview(), media},
    },
    true,
  ) as {version: string};
  fixture = {episode: ep.id, project, headroom: published.version};
});
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(fixtures, {recursive: true, force: true});
});

test('a lane duck edit on the "Headroom" version stops the pump, renders like the app kernel, and costs nothing', async () => {
  const used = app.store.used(),
    value = (samples: Int16Array, t: number) => samples[Math.round(t * RATE) * 2] / 32768;
  const before = await rendered(fixture.headroom);
  // Halfway through a 0.75 s pause the old duck (no hold) has climbed back to ~75% (eased release since round 5):
  // 0.075 instead of the 0.02 floor.
  expect(value(before, 1.375)).toBeCloseTo(0.0753, 3);
  const branch = await call('propose_sync_edits', {
    baseVersion: fixture.headroom,
    requestKey: 'phrase-duck',
    device: crypto.randomUUID(),
    label: 'Phrase ducking',
    operations: [{kind: 'duck', lane: 'Music', hold: 2, attack: 0.3, release: 1}],
  });
  expect(branch.isError).toBeUndefined();
  const version = branch.structuredContent.version as string,
    read = (await call('get_sync_version', {version})).structuredContent,
    after = await rendered(version);
  expect(JSON.stringify(read)).toContain('"hold":2');
  // The app kernel's levels for the edited project, against the service render, every 50 ms.
  const edited = app.sync.versions.get(version),
    {currentProject} = await import('../studio/model'),
    {unpackDocument} = await import('../studio/document-codec'),
    project = currentProject(unpackDocument(edited.snapshot.document)),
    plan = renderSpec(project),
    bed = plan.clips.find(c => c.src.includes(BED))!,
    voice = (t: number) => (plan.speech!.some(r => t >= r.start && t < r.end) ? 0.2 : 0);
  for (let t = 0.025; t < plan.duration - 0.05; t += 0.05) {
    const expected = voice(t) + 0.1 * mixGain(bed.mix!, t - bed.start, plan.speech!, plan.origin!, bed.start);
    expect(Math.abs(value(after, t) - expected)).toBeLessThan(2e-3);
  }
  // Held at the floor through both pauses; released over 1 s after the last line, into the [GAP 2].
  expect(value(after, 1.375)).toBeCloseTo(0.02, 3);
  expect(value(after, 3.125)).toBeCloseTo(0.02, 3);
  expect(value(after, 5)).toBeCloseTo(0.1 * (0.2 + 0.8 * 0.5), 3);
  // Lines are untouched: identical voice samples.
  expect(value(after, 0.5)).toBe(value(before, 0.5));
  expect(fishCalls).toBe(0);
  expect(app.store.used()).toBe(used);
});

test('duck edits are refused on speech, on an empty lane, and with both clip and lane; proposals store clip ops', async () => {
  const bed = fixture.project.segments.find(s => s.role === 'music')!.id,
    base = {baseVersion: fixture.headroom, device: crypto.randomUUID(), label: 'Bad'};
  const speech = await call('propose_sync_edits', {
    ...base,
    requestKey: 'bad-1',
    operations: [{kind: 'duck', clip: '1', hold: 2}],
  });
  expect(speech.isError).toBe(true);
  expect(speech.structuredContent.error).toContain('not music');
  const lane = await call('propose_sync_edits', {
    ...base,
    requestKey: 'bad-2',
    operations: [{kind: 'duck', lane: 'Maya', hold: 2}],
  });
  expect(lane.structuredContent.error).toContain('lanes with ducked music: Music');
  const both = await call('propose_sync_edits', {
    ...base,
    requestKey: 'bad-3',
    operations: [{kind: 'duck', lane: 'Music', clip: bed, hold: 2}],
  });
  expect(both.isError).toBe(true);
  const empty = await call('propose_sync_edits', {
    ...base,
    requestKey: 'bad-4',
    operations: [{kind: 'duck', clip: bed}],
  });
  expect(empty.isError).toBe(true);
  // An agent edit proposal against a shared context: the lane resolves to clip operations the app accepts.
  const context = app.agents.saveContext({
    episode: fixture.episode,
    client: 'duck-edit',
    requestKey: 'duck-context',
    project: contextProject(fixture.project),
  });
  const args = {
    contextId: context.id,
    requestKey: 'duck-proposal',
    label: 'Phrase ducking',
    explanation: 'Hold through pauses.',
    operations: [{kind: 'duck', lane: 'music', hold: 2, attack: 0.3, release: 1}],
  };
  const created = await call('create_edit_proposal', args);
  expect(created.isError).toBeUndefined();
  const proposal = (await call('get_edit_proposal', {proposalId: created.structuredContent.id})).structuredContent;
  expect(proposal.proposal.operations).toEqual([{kind: 'duck', clip: bed, hold: 2, attack: 0.3, release: 1}]);
  // Replaying the same request key with the same lane edit is idempotent.
  expect((await call('create_edit_proposal', args)).structuredContent.id).toBe(created.structuredContent.id);
  expect(fishCalls).toBe(0);
});
