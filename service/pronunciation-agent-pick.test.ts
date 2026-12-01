// R4 (carried from Jace 2, "owner-only pronunciation picks"): an agent with the generate scope picks a show
// pronunciation and the next prepared episode sends the respelling to Fish; evidence saves that try to choose
// point at select_show_pronunciation; a script that already carries the respelling matches no term. Fish is
// never called.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';

const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const fish = {tools: async () => [], call: offline, begin: offline, finish: offline};
const source = {title: 'Guide', excerpt: 'By ear.', retrieved: 1, kind: 'internal' as const, reference: 'guide'};

test('an agent pick reaches the text Fish is sent; evidence saves that choose say which tool chooses', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-agent-pick-`);
  const app = createService({
    dir,
    token: 'pick-owner',
    fish: fish as any,
    providerKeys: {},
    providerTransport: offline,
    musicTransport: offline,
    musicDownload: offline,
    voiceUpload: offline,
  });
  const principal: AgentPrincipal = {
    kind: 'agent',
    id: 'conn-podbot',
    label: 'Pod Bot',
    scopes: ['read', 'propose', 'generate'],
    resources: null,
  };
  const podbot = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: false, principal, requestId: 'pick'})) as any;
  try {
    const show = app.production.saveShow({name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const alt = crypto.randomUUID(),
      entry = {
        id: crypto.randomUUID(),
        term: 'Beleren',
        locale: 'en-US',
        meaning: 'Jace’s surname',
        alternatives: [{id: alt, rendering: 'Bell-er-in', notation: 'respelling', note: '', sources: [source]}],
        chosen: null,
        revision: 0,
      };
    // Choosing through the evidence tools is refused, and the error names the tool that chooses.
    const bulk = await podbot('save_pronunciation_evidence_bulk', {
      showId: show.id,
      expectedRevision: 0,
      requestKey: 'bulk',
      entries: [{...entry, chosen: alt}],
    });
    expect(bulk.isError).toBe(true);
    expect(JSON.stringify(bulk.structuredContent)).toContain('select_show_pronunciation');
    expect(
      (await podbot('save_pronunciation_evidence', {showId: show.id, expectedRevision: 0, requestKey: 'e', entry}))
        .isError,
    ).toBeUndefined();
    // A draft prepared before the pick, from a script with plain spellings, applies nothing yet.
    const script = 'Narrator: Welcome back to the story of Jace Beleren.';
    const before = (await podbot('prepare_episode', {requestKey: 'before', showId: show.id, title: 'Before', script}))
      .structuredContent;
    expect(before.appliedPronunciations).toEqual([]);
    expect(before.lines[0].sentText).toBe('Welcome back to the story of Jace Beleren.');
    // Pod Bot picks (generate scope; the show allows agent choices by default).
    const picked = await podbot('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 1,
      requestKey: 'pick',
      entry: {...entry, chosen: alt, revision: 1},
    });
    expect(picked.isError).toBeUndefined();
    // A draft prepared after the pick sends the respelling; the stored script keeps the plain name.
    const after = (await podbot('prepare_episode', {requestKey: 'after', showId: show.id, title: 'After', script}))
      .structuredContent;
    expect(after.appliedPronunciations).toEqual([
      expect.objectContaining({term: 'Beleren', rendering: 'Bell-er-in', lines: ['1']}),
    ]);
    expect(after.lines[0].text).toBe('Welcome back to the story of Jace Beleren.');
    expect(after.lines[0].sentText).toBe('Welcome back to the story of Jace Bell-er-in.');
    // A script that already carries the respelling (the Jace 3 script) matches no term: nothing is applied.
    const baked = (
      await podbot('prepare_episode', {
        requestKey: 'baked',
        showId: show.id,
        title: 'Baked',
        script: 'Narrator: Welcome back to the story of Jace Bell-er-in.',
      })
    ).structuredContent;
    expect(baked.appliedPronunciations).toEqual([]);
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
