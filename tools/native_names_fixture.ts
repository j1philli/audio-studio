/**
 * R3 native check (macOS host): an agent connection chooses a show pronunciation and the owner's
 * pronunciation list says "Chosen by Podbot"; the owner turns agent choices off with the switch; the
 * Review screen lists every show name the line checks located ("Names to hear") and a tap plays just
 * that name. Fixture Fish and a fixture speech recognizer; no paid calls, nothing opens a URL.
 *
 *   .tools/bun/bun-darwin-aarch64/bun tools/native_names_fixture.ts macos
 */
import {mkdtempSync, rmSync} from 'node:fs';
import {basename, join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import type {Recognizer} from '../service/line-checks';
import type {Heard} from '../service/line-compare';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..');
if (!['macos', 'ios'].includes(host)) throw new Error('Usage: bun tools/native_names_fixture.ts macos|ios');
const dir = mkdtempSync(`${tmpdir()}/r3c-native-names-`),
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
const words = (spec: [string, number, number][]): Heard => ({
  text: spec.map(w => w[0]).join(' '),
  words: spec.map(([word, start, end]) => ({word, start, end})),
});
/** Hears the line without help as "Jace Balloon … Ojin", and with the glossary as "Jace Balloon … Ugin". */
const recognizer: Recognizer & {calls: number} = {
  name: 'fixture',
  calls: 0,
  available: () => true,
  async transcribe(path, options) {
    recognizer.calls++;
    if (!basename(path).endsWith('.wav')) throw new Error('Unexpected recording.');
    return words([
      ['Jace', 1, 1.25],
      ['Balloon', 1.25, 1.75],
      ['met', 2, 2.25],
      [options.prompt ? 'Ugin' : 'Ojin', 2.5, 3],
      ['at', 3, 3.25],
      ['dawn.', 3.25, 3.75],
    ]);
  },
};
const token = 'r3c-names-fixture-only',
  app = createService({dir, token, fish, recognizer});
app.worker.download = async () => new Response(audio);
const show = app.production.saveShow({
  name: 'MTG Lore',
  cast: [{name: 'Maya', voiceId: 'fixture-local', personality: 'Local system voice fixture'}],
});
const podbot = app.agentTokens.verify(
    app.agentTokens.issue({label: 'Podbot', scopes: ['read', 'propose', 'generate'], days: 1}).token,
  )!,
  asAgent = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: false, principal: podbot, requestId: 'r3c'})) as any,
  must = async (name: string, args: Record<string, unknown>) => {
    const result = await asAgent(name, args);
    if (result.isError) throw new Error(`${name}: ${JSON.stringify(result.structuredContent)}`);
    return result.structuredContent;
  };
const source = {title: 'Host call', excerpt: 'By ear.', retrieved: 1, kind: 'owner', reference: 'by ear, Nov 19'};
const alt = (rendering: string) => ({
    id: crypto.randomUUID(),
    rendering,
    notation: 'respelling',
    note: '',
    sources: [source],
  }),
  jace = {
    id: crypto.randomUUID(),
    term: 'Jace Beleren',
    locale: 'en-US',
    meaning: 'Planeswalker',
    alternatives: [alt('Jace BELL-er-en')],
    chosen: null,
    revision: 0,
  },
  ugin = {
    id: crypto.randomUUID(),
    term: 'Ugin',
    locale: 'en-US',
    meaning: 'Spirit dragon',
    alternatives: [alt('OO-gin'), alt('YOO-jin')],
    chosen: null,
    revision: 0,
  };
await must('save_pronunciation_evidence_bulk', {
  showId: show.id,
  expectedRevision: 0,
  requestKey: 'terms',
  entries: [jace, ugin],
});
// Podbot (generate scope) chooses Ugin's rendering; the owner never touched it.
await must('select_show_pronunciation', {
  showId: show.id,
  expectedRevision: 1,
  requestKey: 'choose-ugin',
  entry: {...ugin, chosen: ugin.alternatives[0].id, revision: 1},
});
const ep = await must('prepare_episode', {
  requestKey: 'names',
  showId: show.id,
  title: 'Names',
  script: 'Maya: Jace Beleren met Ugin at dawn.',
});
await must('generate_episode', {episodeId: ep.id, revision: 1});
await app.worker.tick();
await app.worker.tick();
if (app.production.episode(ep.id).status !== 'ready_for_review') throw new Error('Fixture generation failed.');
await must('check_episode_lines', {episodeId: ep.id});
await app.lineChecks.drain();
const names = await must('list_name_occurrences', {episodeId: ep.id});
if (names.counts.total !== 2 || names.counts.mismatch !== 1) throw new Error(`Names: ${JSON.stringify(names.counts)}`);
const plan = `test "agent pronunciation choices are attributed and can be turned off; Review plays each show name"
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
  tap "catalog-episode:${ep.id}"
  clock data
  clock settle
  expect state project.src == "episode:${ep.id}"
  tap "section-review"
  clock data
  clock settle
  expect tree has "service-names"
  expect state serviceChecks.nameRows.length == 2
  expect state serviceChecks.nameRows.0.title == "Jace Beleren · heard “jace balloon”"
  expect state serviceChecks.nameRows.0.severity == "high"
  expect state serviceChecks.nameRows.1.title == "Ugin · heard “ugin”"
  expect state serviceChecks.nameSummary == "Names: 2 occurrences of 2 terms · 1 heard as another word"
  tap "service-name-name:1:1"
  clock settle
  expect state selected == "1"
  expect state reviewRange == true
  expect state rangeStart == 2.2
  expect state rangeEnd == 3.3
  tap "section-produce"
  clock settle
  tap "open-pronunciations"
  clock data
  clock settle
  tap "pronunciation-refresh"
  clock data
  clock settle
  expect state pronunciationError == ""
  expect state pronunciations.agentsMaySelect == true
  expect text "pronunciation-chosen-by-${ugin.id}" == "Chosen by Podbot"
  expect tree missing "pronunciation-chosen-by-${jace.id}"
  tap "pronunciation-agents-choose"
  clock data
  clock settle
  expect state pronunciationError == ""
  expect state pronunciations.agentsMaySelect == false
`;
const planPath = join(root, '.tools', `r3c-names-${host}.test.contract`);
await Bun.write(planPath, plan);
const server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
try {
  const storage = `r3c-names-${host}-${crypto.randomUUID().slice(0, 8)}`,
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
  if (await proc.exited) throw new Error('Native names workflow failed.');
  // The switch reached the service: agent choices are now refused for this show.
  const refused = await asAgent('select_show_pronunciation', {
    showId: show.id,
    expectedRevision: 2,
    requestKey: 'choose-jace',
    entry: {...jace, chosen: jace.alternatives[0].id, revision: 1},
  });
  const outcome = {
    agentsMaySelect: app.production.show(show.id).agentsMaySelectPronunciations,
    refusedCode: refused.structuredContent?.code,
    recognizerCalls: recognizer.calls,
    fishCalls,
  };
  if (outcome.agentsMaySelect !== false || outcome.refusedCode !== 'agent_choices_off')
    throw new Error(`Unexpected service state: ${JSON.stringify(outcome)}`);
  console.log(JSON.stringify({host, storage, ...outcome, paidProviderCalls: 0}));
} finally {
  server.stop(true);
  await app.lineChecks.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(planPath, {force: true});
}
