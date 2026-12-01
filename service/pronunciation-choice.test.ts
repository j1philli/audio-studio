// R3 item 8: agents with the generate scope may choose show pronunciations (unless the owner turns it
// off); every choice records who made it; the owner overrides at any time. Fish is never called.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';
import {pronunciationView} from '../studio/pronunciation';

const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const fish = {tools: async () => [], call: offline, begin: offline, finish: offline};
const source = {
  title: 'Owner’s call',
  excerpt: 'By ear.',
  retrieved: 1,
  kind: 'owner' as const,
  reference: 'by ear, Nov 19',
};

test('agents choose, the owner overrides, the setting turns agent choices off', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-pron-choice-`);
  const app = createService({
    dir,
    token: 'choice-owner',
    fish: fish as any,
    providerKeys: {},
    providerTransport: offline,
    musicTransport: offline,
    musicDownload: offline,
    voiceUpload: offline,
  });
  let clock = 1_700_000_000_000;
  (app.creative.resources as any).now = () => clock;
  const agent = (scopes: AgentPrincipal['scopes'], label = 'Pod Bot'): AgentPrincipal => ({
    kind: 'agent',
    id: 'conn-' + label.replace(/\W/g, ''),
    label,
    scopes,
    resources: null,
  });
  const as = (principal: AgentPrincipal | null) => async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: !principal, principal, requestId: 'choice'})) as any;
  const owner = as(null),
    podbot = as(agent(['read', 'propose', 'generate'])),
    other = as(agent(['read', 'propose', 'generate'], 'Helper')),
    proposer = as(agent(['read', 'propose'], 'Researcher'));
  const ownerHttp = (path: string, body?: unknown) =>
    app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer choice-owner', 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
  try {
    const show = app.production.saveShow({name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    expect(show.agentsMaySelectPronunciations).toBeUndefined();
    const a = crypto.randomUUID(),
      b = crypto.randomUUID(),
      entry = {
        id: crypto.randomUUID(),
        term: 'Beleren',
        locale: 'en-US',
        meaning: 'Jace’s surname',
        alternatives: [
          {id: a, rendering: 'BELL-er-en', notation: 'respelling', note: '', sources: [source]},
          {id: b, rendering: 'buh-LEER-en', notation: 'respelling', note: '', sources: [source]},
        ],
        chosen: null,
        revision: 0,
      };
    expect(
      (await podbot('save_pronunciation_evidence', {showId: show.id, expectedRevision: 0, requestKey: 'e', entry}))
        .isError,
    ).toBeUndefined();

    // The propose scope alone cannot choose.
    const denied = await proposer('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 1,
      requestKey: 's0',
      entry: {...entry, chosen: a, revision: 1},
    });
    expect([denied.isError, denied.structuredContent.code]).toEqual([true, 'forbidden']);

    // An agent with generate chooses; the service records who and when (client values are ignored).
    const chose = await podbot('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 1,
      requestKey: 's1',
      entry: {...entry, chosen: a, revision: 1, chosenBy: {kind: 'owner'}, chosenAt: 5},
    });
    expect(chose.isError).toBeUndefined();
    let read = (await podbot('get_show_pronunciations', {showId: show.id})).structuredContent;
    expect(read.pronunciations[0]).toMatchObject({
      chosen: a,
      status: 'chosen',
      chosenBy: {kind: 'agent', connection: 'conn-PodBot', label: 'Pod Bot'},
      chosenAt: clock,
    });
    // Replaying the same request returns the original result.
    const replay = await podbot('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 1,
      requestKey: 's1',
      entry: {...entry, chosen: a, revision: 1},
    });
    expect(replay.structuredContent.revision).toBe(2);

    // An agent may not edit the term or clear a choice; another agent may re-choose an agent's choice.
    const renamed = await other('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 2,
      requestKey: 's2',
      entry: {...read.pronunciations[0], term: 'Belerin', chosen: b},
    });
    expect(renamed.structuredContent.code).toBe('forbidden');
    const cleared = await other('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 2,
      requestKey: 's3',
      entry: {...read.pronunciations[0], chosen: null},
    });
    expect(cleared.structuredContent.code).toBe('forbidden');
    clock += 1000;
    const rechose = await other('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 2,
      requestKey: 's4',
      entry: {...read.pronunciations[0], chosen: b},
    });
    expect(rechose.isError).toBeUndefined();
    read = (await owner('get_show_pronunciations', {showId: show.id})).structuredContent;
    expect(read.pronunciations[0]).toMatchObject({
      chosen: b,
      chosenBy: {kind: 'agent', label: 'Helper'},
      chosenAt: clock,
    });

    // The app reads the setting and shows who chose.
    const memory = (await (await ownerHttp(`/v1/shows/${show.id}/pronunciations`)).json()) as any;
    expect(memory.agentsMaySelectPronunciations).toBe(true);
    const view = pronunciationView({base: memory, pending: [], remote: null});
    expect(view.agentsMaySelect).toBe(true);
    expect(view.entries[0].chosenBy).toBe('Chosen by Helper');

    // The owner overrides through the app route; agents can no longer replace the owner's choice.
    clock += 1000;
    const shared = await ownerHttp(`/v1/shows/${show.id}/pronunciations`, {
      expectedRevision: 3,
      requestKey: 'owner-1',
      entry: {...memory.pronunciations[0], chosen: a},
    });
    expect(shared.status).toBe(200);
    const after = (await shared.json()) as any;
    expect(after.pronunciations[0]).toMatchObject({chosen: a, chosenBy: {kind: 'owner'}, chosenAt: clock});
    expect(pronunciationView({base: after, pending: [], remote: null}).entries[0].chosenBy).toBe('Chosen by you');
    const blocked = await podbot('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 4,
      requestKey: 's5',
      entry: {...after.pronunciations[0], chosen: b},
    });
    expect(blocked.structuredContent.code).toBe('owner_choice');
    // Evidence saves keep the choice and who made it.
    const c = crypto.randomUUID();
    await podbot('save_pronunciation_evidence', {
      showId: show.id,
      expectedRevision: 4,
      requestKey: 'e2',
      entry: {
        ...after.pronunciations[0],
        alternatives: [
          ...after.pronunciations[0].alternatives,
          {id: c, rendering: 'beh-LAIR-en', notation: 'respelling', note: '', sources: [source]},
        ],
      },
    });
    read = (await owner('get_show_pronunciations', {showId: show.id})).structuredContent;
    expect(read.pronunciations[0]).toMatchObject({chosen: a, chosenBy: {kind: 'owner'}, revision: 5});

    // The owner turns agent choices off in the app; saving the show without the field keeps it off.
    const off = await ownerHttp(`/v1/shows/${show.id}/settings`, {agentsMaySelectPronunciations: false});
    expect(((await off.json()) as any).agentsMaySelectPronunciations).toBe(false);
    const kept = app.production.saveShow({
      id: show.id,
      expectedRevision: app.production.show(show.id).revision,
      name: 'MTG Lore',
      cast: [{name: 'Narrator', voiceId: 'v', personality: 'Warm'}],
    });
    expect(kept.agentsMaySelectPronunciations).toBe(false);
    const second = {...entry, id: crypto.randomUUID(), term: 'Ugin', chosen: null, revision: 0};
    await owner('save_pronunciation_evidence', {showId: show.id, expectedRevision: 5, requestKey: 'e3', entry: second});
    const refused = await podbot('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 6,
      requestKey: 's6',
      entry: {...second, chosen: a, revision: 1},
    });
    expect(refused.structuredContent.code).toBe('agent_choices_off');
    expect(
      ((await (await ownerHttp(`/v1/shows/${show.id}/pronunciations`)).json()) as any).agentsMaySelectPronunciations,
    ).toBe(false);
    // The owner still chooses over MCP.
    expect(
      (
        await owner('select_show_pronunciation', {
          showId: show.id,
          expectedRevision: 6,
          requestKey: 'o2',
          entry: {...second, chosen: a, revision: 1},
        })
      ).isError,
    ).toBeUndefined();
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
