// Round 6 #4: newly prepared episodes record loopLayout 2 (service-side episode data, not the project
// document); existing episodes keep no loopLayout, so their layout never changes.
import {afterAll, expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';

const dir = mkdtempSync(join(tmpdir(), 'studio-loop-layout-'));
const app = createService({
  dir,
  token: 'loop-layout',
  fish: {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
        },
      },
    ],
    call: async () => {
      throw new Error('No Fish calls here.');
    },
  } as any,
  providerKeys: {},
  recognizer: null,
});
app.worker.tick = async () => {};
afterAll(async () => {
  await app.renders.stop();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
});
const stored = (id: string) =>
  JSON.parse((app.store.db.query('SELECT data FROM episodes WHERE id=?').get(id) as {data: string}).data);

test('prepare records loopLayout 2; an existing episode keeps none, through draft updates', () => {
  const show = app.production.saveShow({name: 'Jace', cast: [{name: 'N', voiceId: 'v', personality: ''}]}),
    fresh = app.production.prepare({requestKey: 'new', showId: show.id, title: 'New', script: 'N: One.'});
  expect(stored(fresh.id).loopLayout).toBe(2);
  expect(fresh.loopLayout).toBe(2);
  expect(app.production.agentEpisode(fresh.id).loopLayout).toBe(2);
  // A draft update keeps it (and it is not content: the same update is still a no-op).
  const updated = app.production.updateDraft({episodeId: fresh.id, expectedRevision: 1, script: 'N: Two.'});
  expect(updated.revision).toBe(2);
  expect(stored(fresh.id).loopLayout).toBe(2);
  expect(app.production.updateDraft({episodeId: fresh.id, expectedRevision: 2, script: 'N: Two.'}).revision).toBe(2);
  // An episode prepared before round 6 has no loopLayout and keeps none.
  const old = app.production.prepare({requestKey: 'old', showId: show.id, title: 'Old', script: 'N: One.'}),
    {loopLayout: _, ...before} = stored(old.id);
  app.store.db.query('UPDATE episodes SET data=? WHERE id=?').run(JSON.stringify(before), old.id);
  expect(app.production.episode(old.id).loopLayout).toBeUndefined();
  app.production.updateDraft({episodeId: old.id, expectedRevision: 1, script: 'N: Three.'});
  expect('loopLayout' in stored(old.id)).toBe(false);
});
