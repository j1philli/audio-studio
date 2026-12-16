/**
 * Review queue (docs/podbot-feedback-2026-11-19/review-queue/PLAN.md): note states, Pod Bot's link and address
 * tools, the owner's verdicts, idempotency, and what devices read with the notes.
 */
import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';
import {migrate, migrations, schemaVersion} from './migrations';

const owner = 'review-queue-owner-test-token-0123456789abcdef';
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
        required: ['text', 'voice_id'],
        additionalProperties: false,
      },
    },
  ],
  call: async () => {
    throw new Error('Fish is never called in this test.');
  },
};

function setup() {
  const dir = mkdtempSync(`${tmpdir()}/review-queue-`),
    app = createService({dir, token: owner, fish: fish as any, providerKeys: {}});
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const show = app.production.saveShow({name: 'Queue', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]}),
    other = app.production.saveShow({name: 'Other', cast: [{name: 'Eli', voiceId: 'eli', personality: ''}]});
  const agent = (label: string, scopes: string[], resources: unknown = null) =>
    app.agentTokens.verify(app.agentTokens.issue({label, scopes, days: 1, resources}).token)!;
  const call = async (p: AgentPrincipal | null, name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: p === null, principal: p, requestId: 'queue'})) as any;
  const http = async (path: string, body?: unknown) => {
    const res = await app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
    return {status: res.status, body: (await res.json()) as any};
  };
  const prepare = (key: string, showId = show.id) =>
    app.production.prepare({
      requestKey: key,
      showId,
      title: 'Queue ' + key,
      script: 'Maya: One.\nMaya: Two.\nMaya: Three.',
      pause: 0,
    });
  return {
    app,
    show,
    other,
    agent,
    call,
    http,
    prepare,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

/** An owner note as a device delivers it: it heard script line `line` (asset id "n", or "n@<take>"). */
function note(entityId: string, line: number, comment: string, extra: Record<string, unknown> = {}) {
  return {
    id: entityId.slice(0, 8),
    entityId,
    at: line * 2,
    end: line * 2 + 1,
    kind: 'fix',
    comment,
    version: 1,
    anchor: {
      revision: 0,
      references: [
        {
          clipId: String(line),
          assetId: String(line),
          src: `app:/data/${line}.wav`,
          sourceStart: 0,
          sourceEnd: 1,
          speaker: 'Maya',
          text: ['One.', 'Two.', 'Three.'][line - 1] ?? '',
          jobId: '',
        },
      ],
    },
    ...extra,
  };
}
const A = '11111111-1111-4111-8111-111111111111',
  B = '22222222-2222-4222-8222-222222222222',
  C = '33333333-3333-4333-8333-333333333333';

function deliver(t: ReturnType<typeof setup>, episode: string, notes: unknown[], key: string) {
  return t.app.production.feedback(episode, {clientId: 'phone', deliveryId: key, notes, revision: 0});
}
function take(t: ReturnType<typeof setup>, episode: string, line: string) {
  const job = crypto.randomUUID();
  t.app.store.db
    .query('INSERT INTO episode_takes VALUES (?,?,?,?,?,?)')
    .run(job, episode, line, 'Two, slower.', '', Date.now());
  return job;
}
function version(t: ReturnType<typeof setup>, episode: string) {
  const id = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  t.app.store.db
    .query('INSERT INTO cloud_versions(id,episode,device,base,parents,body,created,label) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, episode, 'agent', null, '[]', '{}', Date.now(), 'Edit');
  return id;
}

test('MCP and HTTP list keep and fix notes in every state without filters', async () => {
  const t = setup();
  try {
    const {id: episodeId} = t.prepare('all-notes'),
      agent = t.agent('Pod Bot', ['read', 'propose']),
      list = async (filters = {}) =>
        (await t.call(agent, 'list_review_notes', {episodeId, ...filters})).structuredContent;
    deliver(t, episodeId, [note(A, 1, 'Use this for socials', {kind: 'keep'}), note(B, 2, 'Too fast')], 'd1');
    const check = async (state: string, praiseState = 'open') => {
      const expected = [
        {entityId: A, kind: 'keep', state: praiseState, comment: 'Use this for socials'},
        {entityId: B, kind: 'fix', state},
      ];
      expect((await list()).notes).toMatchObject(expected);
      expect((await t.http(`/v1/episodes/${episodeId}/note-reviews`)).body.notes).toMatchObject(expected);
      expect((await t.http(`/v1/episodes/${episodeId}/notes`)).body.notes).toMatchObject(expected);
      expect((await t.http(`/v1/episodes/${episodeId}`)).body.feedback).toMatchObject(expected);
      expect((await t.call(agent, 'get_episode', {episodeId})).structuredContent.feedback).toMatchObject(expected);
    };
    await check('open');
    expect((await list({includePraise: false})).notes).toMatchObject([{entityId: B}]);
    await t.call(agent, 'address_review_note', {episodeId, entityIds: [B], summary: 'Slowed down', requestKey: 'a'});
    await check('addressed');
    expect((await list({states: ['open']})).notes).toMatchObject([{entityId: A, kind: 'keep'}]);
    for (const verdict of ['fixed', 'reopened']) {
      await t.http(`/v1/episodes/${episodeId}/note-reviews/verdict`, {entityId: B, verdict, requestKey: verdict});
      await check(verdict);
    }
    // A keep note can also have an owner verdict.
    await t.http(`/v1/episodes/${episodeId}/note-reviews/verdict`, {
      entityId: A,
      verdict: 'fixed',
      requestKey: 'keep-fixed',
    });
    await check('reopened', 'fixed');
  } finally {
    await t.close();
  }
});

test('older notes with the same local id on different devices remain distinct and read-only', async () => {
  const t = setup();
  try {
    const {id: episodeId} = t.prepare('legacy'),
      agent = t.agent('Pod Bot', ['read', 'propose']);
    for (const [clientId, kind] of [
      ['phone', 'keep'],
      ['mac', 'fix'],
    ]) {
      t.app.production.feedback(episodeId, {
        clientId,
        revision: 0,
        notes: [{id: '1', at: 0, end: 1, kind, comment: clientId}],
      });
    }
    const notes = (await t.call(agent, 'list_review_notes', {episodeId})).structuredContent.notes;
    expect(notes).toMatchObject([
      {kind: 'keep', state: 'open', readOnly: true},
      {kind: 'fix', state: 'open', readOnly: true},
    ]);
    expect(notes[0].entityId).not.toBe(notes[1].entityId);
    expect((await t.http(`/v1/episodes/${episodeId}/note-reviews`)).body.notes).toEqual(notes);
    const feedback = (await t.call(agent, 'get_episode', {episodeId})).structuredContent.feedback;
    expect(feedback).toMatchObject([{entityId: notes[0].entityId}, {entityId: notes[1].entityId}]);
    const addressed = await t.call(agent, 'address_review_note', {
      episodeId,
      entityIds: [notes[1].entityId],
      summary: 'Retaken',
      requestKey: 'a',
    });
    expect(addressed.structuredContent.code).toBe('note_not_found');
  } finally {
    await t.close();
  }
});

test('a note goes open → addressed → fixed, or back to reopened and addressed again, with history', async () => {
  const t = setup();
  try {
    const ep = t.prepare('flow'),
      podbot = t.agent('Pod Bot', ['read', 'propose']);
    deliver(t, ep.id, [note(A, 2, 'Too fast'), note(B, 3, 'Name stress'), note(C, 1, '', {kind: 'keep'})], 'd1');

    // Open: all live notes contribute to the state counts, including bare praise taps.
    let list = (await t.call(podbot, 'list_review_notes', {episodeId: ep.id})).structuredContent;
    expect(list.notes.map((n: any) => [n.entityId, n.lineId, n.lineLabel, n.state, n.rev])).toEqual([
      [C, '1', 'L1', 'open', 0],
      [A, '2', 'L2', 'open', 0],
      [B, '3', 'L3', 'open', 0],
    ]);
    expect(list.counts).toEqual({open: 3, addressed: 0, fixed: 0, reopened: 0});
    expect(
      (await t.call(podbot, 'list_review_notes', {episodeId: ep.id, includePraise: true})).structuredContent.notes,
    ).toHaveLength(3);
    expect(
      (await t.call(podbot, 'list_review_notes', {episodeId: ep.id, lineId: '3'})).structuredContent.notes.map(
        (n: any) => n.entityId,
      ),
    ).toEqual([B]);

    // Pod Bot retakes L2 and addresses the note with the take.
    const retake = take(t, ep.id, '2');
    const addressed = await t.call(podbot, 'address_review_note', {
      episodeId: ep.id,
      entityIds: [A],
      summary: 'Retook L2 slower and adopted it.',
      links: [{kind: 'take', takeId: retake}],
      requestKey: 'pb-1',
    });
    expect(addressed.isError).toBeFalsy();
    expect(addressed.structuredContent).toMatchObject({
      notes: [{entityId: A, state: 'addressed', rev: 1, seq: 1, changed: true}],
      replayed: false,
    });

    // Devices read the state with the notes.
    const notes = await t.http(`/v1/episodes/${ep.id}/notes`);
    expect(notes.body.notes).toHaveLength(3);
    expect(notes.body.reviews).toMatchObject([
      {
        entityId: A,
        state: 'addressed',
        rev: 1,
        summary: 'Retook L2 slower and adopted it.',
        by: {kind: 'agent', label: 'Pod Bot'},
        links: [{kind: 'take', takeId: retake, line: 2}],
      },
    ]);
    const seq1 = notes.body.reviewSeq;
    expect(seq1).toBeGreaterThan(0);
    // The episode list says how many wait for the owner.
    const library = await t.http('/v1/library');
    expect(library.body.episodes.find((e: any) => e.id === ep.id).toCheck).toBe(1);

    // The owner listens and sends it back with a reason; then Pod Bot tries again.
    const back = await t.http(`/v1/episodes/${ep.id}/note-reviews/verdict`, {
      entityId: A,
      verdict: 'reopened',
      expectedRev: 1,
      comment: 'Still rushed at the end.',
      requestKey: 'mac-1',
    });
    expect(back.status).toBe(200);
    expect(back.body.note).toEqual({entityId: A, state: 'reopened', rev: 1, seq: 2, changed: true});
    // Pod Bot, still working from what it read before the owner's verdict, cannot address the note blind: the
    // refusal carries the owner's reason.
    const blind = await t.call(podbot, 'address_review_note', {
      episodeId: ep.id,
      entityIds: [A],
      summary: 'Done.',
      requestKey: 'pb-blind',
      expectedSeqs: {[A]: 1},
    });
    expect(blind.structuredContent).toMatchObject({
      code: 'note_review_changed',
      seq: 2,
      state: 'reopened',
      ownerReply: 'Still rushed at the end.',
    });
    // Praise can carry a request, but it cannot be marked as an audio fix.
    expect(
      (
        await t.call(podbot, 'address_review_note', {
          episodeId: ep.id,
          entityIds: [C],
          summary: 'Kept.',
          requestKey: 'pb-praise',
        })
      ).structuredContent.code,
    ).toBe('praise_note');
    list = (
      await t.call(podbot, 'list_review_notes', {
        episodeId: ep.id,
        states: ['open', 'reopened'],
        includePraise: false,
        includeDeleted: false,
      })
    ).structuredContent;
    expect(list.notes.map((n: any) => [n.entityId, n.state, n.ownerReply])).toEqual([
      [A, 'reopened', 'Still rushed at the end.'],
      [B, 'open', ''],
    ]);
    const edit = version(t, ep.id);
    await t.call(podbot, 'address_review_note', {
      episodeId: ep.id,
      entityIds: [A],
      summary: 'Slowed the last phrase with a timing edit.',
      links: [{kind: 'edit', versionId: edit}],
      requestKey: 'pb-2',
      expectedSeqs: {[A]: list.notes[0].seq},
    });
    // Fixed: the queue is empty, and the full story stays.
    const fixed = await t.http(`/v1/episodes/${ep.id}/note-reviews/verdict`, {
      entityId: A,
      verdict: 'fixed',
      expectedRev: 2,
      requestKey: 'mac-2',
    });
    expect(fixed.body.note).toEqual({entityId: A, state: 'fixed', rev: 2, seq: 4, changed: true});
    const done = (await t.call(podbot, 'list_review_notes', {episodeId: ep.id, line: 2})).structuredContent.notes[0];
    expect(done.state).toBe('fixed');
    expect(done.links.map((l: any) => l.kind)).toEqual(['take', 'edit']);
    expect(done.history.map((h: any) => [h.action, h.state, h.rev, h.by])).toEqual([
      ['addressed', 'addressed', 1, 'Pod Bot'],
      ['reopened', 'reopened', 1, 'Owner'],
      ['addressed', 'addressed', 2, 'Pod Bot'],
      ['fixed', 'fixed', 2, 'Owner'],
    ]);
    expect((await t.http('/v1/library')).body.episodes.find((e: any) => e.id === ep.id).toCheck).toBe(0);
    expect((await t.http(`/v1/episodes/${ep.id}/notes`)).body.reviewSeq).toBeGreaterThan(seq1);

    // The agent's activity log records each step.
    const activity = (await t.call(null, 'get_agent_activity', {episodeId: ep.id})).structuredContent;
    const kinds = JSON.stringify(activity);
    expect(kinds).toContain('review_note_addressed');
    expect(kinds).toContain('review_note_verdict');
  } finally {
    await t.close();
  }
});

test('verdict rules: fixed from any state, reopen only after a change, Undo back to the queue, stale rev refused', async () => {
  const t = setup();
  try {
    const ep = t.prepare('rules'),
      podbot = t.agent('Pod Bot', ['read', 'propose']);
    deliver(t, ep.id, [note(A, 1, 'Hiss'), note(B, 2, 'Pause too long')], 'd1');
    const verdict = (body: Record<string, unknown>) =>
      t.http(`/v1/episodes/${ep.id}/note-reviews/verdict`, {requestKey: crypto.randomUUID(), ...body});

    // Reopen needs something to reopen; Undo needs a verdict to undo.
    expect((await verdict({entityId: A, verdict: 'reopened'})).body.code).toBe('invalid_transition');
    expect((await verdict({entityId: A, verdict: 'addressed'})).body.code).toBe('invalid_transition');
    // The owner may decide a note is fine without any change.
    expect((await verdict({entityId: B, verdict: 'fixed', expectedRev: 0})).body.note).toMatchObject({
      state: 'fixed',
      changed: true,
    });
    expect((await verdict({entityId: B, verdict: 'fixed'})).body.note.changed).toBe(false);

    await t.call(podbot, 'address_review_note', {
      episodeId: ep.id,
      entityIds: [A],
      summary: 'Denoised L1.',
      requestKey: 'pb-1',
    });
    // Fixed, then changed their mind (Needs work), then Undo: each lands on the same change (rev 1).
    expect((await verdict({entityId: A, verdict: 'fixed', expectedRev: 1})).body.note.state).toBe('fixed');
    expect((await verdict({entityId: A, verdict: 'reopened', expectedRev: 1})).body.note.state).toBe('reopened');
    expect((await verdict({entityId: A, verdict: 'addressed', expectedRev: 1})).body.note.state).toBe('addressed');

    // Pod Bot changes it again while the owner listens to the old change: the old verdict is refused.
    await t.call(podbot, 'address_review_note', {
      episodeId: ep.id,
      entityIds: [A],
      summary: 'Denoised L1 harder.',
      requestKey: 'pb-2',
    });
    const stale = await verdict({entityId: A, verdict: 'fixed', expectedRev: 1});
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({code: 'note_review_changed', rev: 2, state: 'addressed'});

    // Agents cannot give verdicts, and never see the owner tool.
    expect(
      (
        await t.call(podbot, 'set_review_note_verdict', {
          episodeId: ep.id,
          entityId: A,
          verdict: 'fixed',
          requestKey: 'x',
        })
      ).isError,
    ).toBe(true);
    // A fixed note Pod Bot changes again goes back to the queue.
    await verdict({entityId: A, verdict: 'fixed', expectedRev: 2});
    const again = await t.call(podbot, 'address_review_note', {
      episodeId: ep.id,
      entityIds: [A],
      summary: 'Re-rendered after the music change.',
      requestKey: 'pb-3',
    });
    expect(again.structuredContent.notes[0]).toMatchObject({state: 'addressed', rev: 3, changed: true});
    // Owner MCP clients can give verdicts too.
    const viaMcp = await t.call(null, 'set_review_note_verdict', {
      episodeId: ep.id,
      entityId: A,
      verdict: 'fixed',
      expectedRev: 3,
      requestKey: 'owner-mcp',
    });
    expect(viaMcp.structuredContent.note).toMatchObject({state: 'fixed', rev: 3});
  } finally {
    await t.close();
  }
});

test('idempotent writes: a replay returns the first reply, a reused key is refused, a batch is all or nothing', async () => {
  const t = setup();
  try {
    const ep = t.prepare('idem'),
      podbot = t.agent('Pod Bot', ['read', 'propose']),
      other = t.agent('Other bot', ['read', 'propose']);
    deliver(t, ep.id, [note(A, 1, 'One'), note(B, 2, 'Two')], 'd1');
    const args = {episodeId: ep.id, entityIds: [A, B], summary: 'Fixed both lines.', requestKey: 'k1'};
    const first = (await t.call(podbot, 'address_review_note', args)).structuredContent;
    const replay = (await t.call(podbot, 'address_review_note', args)).structuredContent;
    expect(replay).toEqual({...first, replayed: true});
    expect(
      (await t.call(podbot, 'address_review_note', {...args, summary: 'Something else.'})).structuredContent.code,
    ).toBe('request_key_reused');
    // Keys are per connection: another agent's k1 is its own request.
    expect((await t.call(other, 'address_review_note', args)).structuredContent.replayed).toBe(false);
    // The same content again under a new key changes nothing.
    expect(
      (await t.call(podbot, 'address_review_note', {...args, requestKey: 'k2'})).structuredContent.notes.map(
        (n: any) => n.changed,
      ),
    ).toEqual([false, false]);

    // One unknown note refuses the whole batch, and the key stays unused.
    const before = (await t.http(`/v1/episodes/${ep.id}/notes`)).body.reviewSeq;
    const bad = await t.call(podbot, 'address_review_note', {
      ...args,
      entityIds: [A, 'no-such-note'],
      summary: 'Partial.',
      requestKey: 'k3',
    });
    expect(bad.structuredContent.code).toBe('note_not_found');
    expect((await t.http(`/v1/episodes/${ep.id}/notes`)).body.reviewSeq).toBe(before);
    // A stale expectedSeqs entry refuses the batch too.
    const moved = await t.call(podbot, 'address_review_note', {
      ...args,
      summary: 'Again.',
      requestKey: 'k3',
      expectedSeqs: {[A]: 0},
    });
    expect(moved.structuredContent).toMatchObject({code: 'note_review_changed', entityId: A, rev: 1});
    expect((await t.http(`/v1/episodes/${ep.id}/notes`)).body.reviewSeq).toBe(before);
    // Duplicates and stray expectedSeqs are refused before anything is read.
    expect(
      (await t.call(podbot, 'address_review_note', {...args, entityIds: [A, A], requestKey: 'k4'})).structuredContent
        .code,
    ).toBe('duplicate_note');
    expect(
      (
        await t.call(podbot, 'address_review_note', {
          ...args,
          entityIds: [A],
          requestKey: 'k5',
          expectedSeqs: {[B]: 2},
        })
      ).structuredContent.code,
    ).toBe('invalid_arguments');
    // Owner verdicts replay too.
    const v = {entityId: A, verdict: 'fixed', expectedRev: 1, requestKey: 'mac-1'};
    const once = await t.http(`/v1/episodes/${ep.id}/note-reviews/verdict`, v);
    expect(await t.http(`/v1/episodes/${ep.id}/note-reviews/verdict`, v)).toEqual({
      status: 200,
      body: {...once.body, replayed: true},
    });
    expect((await t.http(`/v1/episodes/${ep.id}/note-reviews/verdict`, {...v, verdict: 'reopened'})).body.code).toBe(
      'request_key_reused',
    );
  } finally {
    await t.close();
  }
});

test('links: takes and edits of this episode only; linking keeps the state and the rev a verdict checks', async () => {
  const t = setup();
  try {
    const ep = t.prepare('links'),
      elsewhere = t.prepare('elsewhere'),
      podbot = t.agent('Pod Bot', ['read', 'propose']);
    deliver(t, ep.id, [note(A, 2, 'Too fast')], 'd1');
    const link = (links: unknown[], requestKey: string) =>
      t.call(podbot, 'link_review_note', {episodeId: ep.id, entityId: A, links, requestKey});

    const mine = take(t, ep.id, '2'),
      theirs = take(t, elsewhere.id, '2');
    expect((await link([{kind: 'take', takeId: theirs}], 'l1')).structuredContent.code).toBe('take_other_episode');
    expect((await link([{kind: 'take', takeId: crypto.randomUUID()}], 'l2')).structuredContent.code).toBe(
      'unknown_take',
    );
    expect((await link([{kind: 'edit', versionId: 'a'.repeat(64)}], 'l3')).structuredContent.code).toBe(
      'unknown_version',
    );
    expect((await link([{kind: 'edit', versionId: version(t, elsewhere.id)}], 'l4')).structuredContent.code).toBe(
      'version_other_episode',
    );
    // A line's original generation is a take too (its jobId from get_episode).
    const original = crypto.randomUUID();
    t.app.store.db.query('INSERT INTO episode_lines VALUES (?,?,?)').run(ep.id, '2', original);
    const linked = (
      await link(
        [
          {kind: 'take', takeId: mine},
          {kind: 'take', takeId: original},
        ],
        'l5',
      )
    ).structuredContent;
    expect(linked).toMatchObject({note: {entityId: A, state: 'open', rev: 0, changed: true}, linksAdded: 2});
    // The same link again adds nothing; the devices still saw the first.
    expect((await link([{kind: 'take', takeId: mine}], 'l6')).structuredContent.linksAdded).toBe(0);
    const reviews = (await t.http(`/v1/episodes/${ep.id}/notes`)).body.reviews;
    expect(reviews).toMatchObject([{entityId: A, state: 'open', rev: 0}]);
    expect(reviews[0].links.map((l: any) => [l.takeId, l.line])).toEqual([
      [mine, 2],
      [original, 2],
    ]);
  } finally {
    await t.close();
  }
});

test('deleted notes, agent notes and other shows are refused; reading needs only the read scope', async () => {
  const t = setup();
  try {
    const ep = t.prepare('scope'),
      podbot = t.agent('Pod Bot', ['read', 'propose']),
      reader = t.agent('Reader', ['read']),
      scoped = t.agent('Scoped', ['read', 'propose'], {shows: [t.other.id]});
    deliver(t, ep.id, [note(A, 1, 'Gone soon')], 'd1');
    deliver(t, ep.id, [{...note(A, 1, 'Gone soon'), version: 2, deleted: true}], 'd2');
    const address = (p: AgentPrincipal, entityIds: string[], requestKey: string) =>
      t.call(p, 'address_review_note', {episodeId: ep.id, entityIds, summary: 'x', requestKey});
    expect((await address(podbot, [A], 'a1')).structuredContent.code).toBe('note_deleted');
    const agentNote = (await t.call(podbot, 'add_review_note', {episodeId: ep.id, at: 1, kind: 'fix', comment: 'Mine'}))
      .structuredContent;
    expect((await address(podbot, [agentNote.id], 'a2')).structuredContent.code).toBe('note_not_found');
    expect((await address(reader, [A], 'a3')).structuredContent.code).toBe('forbidden');
    expect((await address(scoped, [A], 'a4')).structuredContent.code).toBe('out_of_scope');
    // Withdrawn notes are visible by default but never counted as live.
    const listed = (await t.call(reader, 'list_review_notes', {episodeId: ep.id})).structuredContent;
    expect((await t.http(`/v1/episodes/${ep.id}/note-reviews`)).body.notes).toEqual(listed.notes);
    expect(
      (await t.call(reader, 'list_review_notes', {episodeId: ep.id, includeDeleted: false})).structuredContent.notes,
    ).toEqual([]);
    expect(listed.notes.map((n: any) => [n.entityId, n.deleted])).toEqual([[A, true]]);
    expect(listed.counts.open).toBe(0);
    // Agent tokens never see the owner's verdict tool.
    const names = t.app.registry.list(false, podbot).map((tool: any) => tool.name);
    expect(names).toContain('address_review_note');
    expect(names).not.toContain('set_review_note_verdict');
  } finally {
    await t.close();
  }
});

test('empty taps on one line come back as one cluster to address together', async () => {
  const t = setup();
  try {
    const ep = t.prepare('cluster'),
      podbot = t.agent('Pod Bot', ['read', 'propose']);
    const taps = [A, B, C].map((id, i) => ({...note(id, 2, ''), at: 4 + i, end: 4 + i}));
    taps.push({...note('praise', 2, '', {kind: 'keep'}), at: 5, end: 5});
    deliver(t, ep.id, taps, 'd1');
    const list = (await t.call(podbot, 'list_review_notes', {episodeId: ep.id})).structuredContent;
    expect(list.notes).toHaveLength(4);
    expect(list.emptyClusters).toEqual([{line: 2, at: 4, end: 6, count: 3, entityIds: [A, B, C]}]);
  } finally {
    await t.close();
  }
});

test('schema 16 adds the review tables; rerunning after a rollback to 15 is a no-op', () => {
  const db = new Database(':memory:');
  expect(migrate(db)).toBe(17);
  expect(migrations[15].version).toBe(16);
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {name: string}[]).map(
    r => r.name,
  );
  expect(tables).toEqual(
    expect.arrayContaining(['note_reviews', 'note_review_events', 'note_review_links', 'note_review_requests']),
  );
  db.query("INSERT INTO note_reviews VALUES ('e','n','fixed',1,'s','',1,'owner','owner','Owner')").run();
  // deploy-32 (schema 15) needs user_version lowered to start; the rows stay, and v16 runs again harmlessly.
  db.exec('PRAGMA user_version=15');
  expect(migrate(db)).toBe(17);
  expect(schemaVersion(db)).toBe(17);
  expect((db.query('SELECT COUNT(*) AS n FROM note_reviews').get() as {n: number}).n).toBe(1);
  db.close();
});
