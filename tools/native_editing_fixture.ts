/**
 * W11 native check (macOS host): the owner deletes test episodes from the show list (long press and
 * swipe, each confirmed), a busy one is refused in place, and an agent connection's review note shows
 * in Review labelled with the connection, where a swipe dismisses it. Fixture Fish only; no paid calls.
 *
 *   .tools/bun/bun-darwin-aarch64/bun tools/native_editing_fixture.ts macos
 */
import {mkdtempSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..');
if (!['macos', 'ios'].includes(host)) throw new Error('Usage: bun tools/native_editing_fixture.ts macos|ios');
const dir = mkdtempSync(`${tmpdir()}/w11-native-editing-`),
  audio = await Bun.file(join(root, 'studio/assets/trial.wav')).arrayBuffer();
let fishCalls = 0;
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        required: ['text', 'voice_id'],
        properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
        additionalProperties: false,
      },
    },
  ],
  call: async () => {
    fishCalls++;
    return {structuredContent: {audio_url: 'https://fixture.invalid/local.wav'}};
  },
} as any;
const token = 'w11-editing-fixture-only',
  app = createService({dir, token, fish});
app.worker.download = async () => new Response(audio);
const show = app.production.saveShow({
  name: 'MTG Lore',
  cast: [{name: 'Maya', voiceId: 'fixture-local', personality: 'Local system voice fixture'}],
});
const podbot = app.agentTokens.verify(
    app.agentTokens.issue({label: 'Podbot', scopes: ['read', 'propose', 'generate'], days: 1}).token,
  )!,
  asAgent = async (name: string, args: Record<string, unknown>) => {
    const result = (await app.registry.call(name, args, {owner: false, principal: podbot, requestId: 'w11'})) as any;
    if (result.isError) throw new Error(`${name}: ${JSON.stringify(result.structuredContent)}`);
    return result.structuredContent;
  };
// The real episode, generated with fixture audio, and three agent-made test episodes.
const real = await asAgent('prepare_episode', {
  requestKey: 'keep-watch',
  showId: show.id,
  title: 'Keep Watch',
  script: 'Maya: This is a local native editing test, not Fish-generated audio.',
});
await asAgent('generate_episode', {episodeId: real.id, revision: 1});
await app.worker.tick();
await app.worker.tick();
if (app.production.episode(real.id).status !== 'ready_for_review') throw new Error('Fixture generation failed.');
const zz = [];
for (const n of [1, 2, 3])
  zz.push(
    await asAgent('prepare_episode', {
      requestKey: `zz-${n}`,
      showId: show.id,
      title: `ZZ test ${n}`,
      script: 'Maya: A cue test.',
    }),
  );
// ZZ test 2 has a line in flight at Fish: deleting it must be refused until it finishes. The worker
// stays idle from here on, so that line never completes during the run.
app.worker.tick = async () => {};
await asAgent('generate_episode', {episodeId: zz[1].id, revision: 1});
app.store.update(app.production.episode(zz[1].id).lines[0].jobId, 'waiting', {task_id: 'fixture-task'});
const note = await asAgent('add_review_note', {
  episodeId: real.id,
  at: 2,
  end: 4,
  kind: 'fix',
  comment: 'Bell-er-in sounds rushed here.',
});
const plan = `test "the owner deletes test episodes from the show list, and reads and dismisses an agent's review note"
  size 402x874
  at "/shows/1/episodes/assets%2Ftrial.wav"
  clock data
  clock settle
  back
  clock settle
  back
  clock settle
  tap "library-settings"
  clock settle
  type "endpoint" "http://127.0.0.1:4318"
  tap "use-token"
  type "token" "${token}"
  tap "connect-service"
  clock data
  clock settle
  back
  clock data
  clock settle
  tap "show-remote:${show.id}"
  clock data
  clock settle
  expect tree has "catalog-episode:${zz[0].id}"
  tap "episode-row-${zz[0].id}" contextmenu
  clock settle
  tap "episode-menu-delete"
  clock settle
  tap "delete-episode-confirm"
  clock data
  clock settle
  expect state episodeDeleteError == ""
  expect tree missing "catalog-episode:${zz[0].id}"
  tap "episode-row-${zz[2].id}-delete"
  clock settle
  tap "delete-episode-cancel"
  clock settle
  expect tree has "catalog-episode:${zz[2].id}"
  tap "episode-row-${zz[2].id}-delete"
  clock settle
  tap "delete-episode-confirm"
  clock data
  clock settle
  expect tree missing "catalog-episode:${zz[2].id}"
  tap "episode-row-${zz[1].id}-delete"
  clock settle
  tap "delete-episode-confirm"
  clock data
  clock settle
  expect tree has "episode-delete-error"
  expect tree has "catalog-episode:${zz[1].id}"
  tap "catalog-episode:${real.id}"
  clock data
  clock settle
  expect state project.src == "episode:${real.id}"
  tap "section-review"
  clock data
  clock settle
  expect text "agent-note-detail-${note.id}" == "Podbot · Fix · 0:02–0:04"
  tap "agent-note-row-${note.id}-delete"
  clock data
  clock settle
  expect state agentNoteError == ""
  expect tree missing "agent-note-${note.id}"
`;
const planPath = join(root, '.tools', `w11-editing-${host}.test.contract`);
await Bun.write(planPath, plan);
const server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
try {
  const storage = `w11-editing-${host}-${crypto.randomUUID().slice(0, 8)}`,
    proc = Bun.spawn(
      [
        join(root, 'tools/native.sh'),
        'agent',
        host,
        ...(host === 'ios' ? ['--sim', process.env.EXACT_SIM || '40D0E63C-09FD-4AA5-A054-367C7AECBEC0'] : []),
        '--seed',
        '1111',
        '--storage',
        storage,
        '--test',
        planPath,
      ],
      {cwd: root, env: process.env, stdout: 'inherit', stderr: 'inherit'},
    );
  if (await proc.exited) throw new Error('Native editing workflow failed.');
  const tomb = (id: string) => app.production.tombstone(id)?.label ?? null;
  const outcome = {
    deleted: zz.map(e => tomb(e.id)),
    noteDismissed: app.reviewNotes.list(real.id, true).find(n => n.id === note.id)?.dismissed,
    fishCalls,
  };
  if (JSON.stringify(outcome.deleted) !== JSON.stringify(['Owner', null, 'Owner']) || !outcome.noteDismissed)
    throw new Error(`Unexpected service state: ${JSON.stringify(outcome)}`);
  console.log(JSON.stringify({host, storage, ...outcome, paidProviderCalls: 0}));
} finally {
  server.stop(true);
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(planPath, {force: true});
}
