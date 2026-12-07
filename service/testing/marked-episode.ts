/** Round 6 #5 tests: an episode with the bundled four-line project, an ad break and a chapter, on a local service. */
import {copyFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from '../server';
import {commit, currentProject, makeProject, openDocument, type Project} from '../../studio/model';
import {packDocument} from '../../studio/document-codec';
import {emptyReview} from '../../studio/review';

const TOKEN = 'ad-markers-owner';
const offline = async () => {
  throw new Error('Network is disabled in this test.');
};

/** The bundled four-line project (lines end 4.94, 11.26, 17.17, 21.79) with a break after line 2 and a chapter. */
export const markedProject = (src: string): Project => ({
  ...makeProject(),
  src,
  markers: [
    {id: 'ad-1', kind: 'ad_break', at: 11.506, label: 'Mid-roll', gap: 0.5},
    {id: 'chapter-1', kind: 'chapter', at: 11.756, label: 'Part two'},
  ],
});

export async function markedFixture(cleanups: (() => Promise<void> | void)[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ad-markers-')),
    app = createService({
      dir,
      token: TOKEN,
      origin: 'http://127.0.0.1:4318',
      providerKeys: {},
      providerTransport: offline,
      musicTransport: offline,
      musicDownload: offline,
      voiceUpload: offline,
    });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  cleanups.push(async () => {
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const show = app.production.saveShow({name: 'Ads', cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'ads', showId: show.id, title: 'Jace', script: 'Maya: Hello.'}),
    ownerDevice = crypto.randomUUID(),
    p = markedProject('episode:' + ep.id),
    file = join(dir, 'input.wav');
  copyFileSync('studio/assets/trial.wav', file);
  const audio = await app.sync.audio.registerFile(file, p.assets[0].duration);
  const seed = app.sync.publish(
    {
      episode: ep.id,
      device: ownerDevice,
      requestKey: 'seed',
      base: null,
      snapshot: {
        format: 1,
        document: packDocument(openDocument(p)),
        review: emptyReview(),
        media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
      },
    },
    true,
  ).version;
  const issued = app.agentTokens.issue({label: 'Claude', scopes: ['propose'], days: 1, autoApply: true}),
    principal = () => app.agentTokens.verify(issued.token)!;
  const project = (version: string) => currentProject(openDocument(app.sync.versions.get(version).snapshot.document));
  const head = () => app.sync.versions.head(ep.id)!;
  const propose = (base: string, requestKey: string, operations: unknown[]) =>
    app.sync.proposeEdits({baseVersion: base, requestKey, label: requestKey, operations}, principal()) as Promise<any>;
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: false, principal: principal(), requestId: 'ads'})) as any;
  const http = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method,
        headers: {Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json'},
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return {status: response.status, body: (await response.json()) as any};
  };
  /** An owner device edits `base` (its own document) and publishes, as automatic sync does. */
  const ownerEdit = (requestKey: string, change: (p: Project) => Project, base = head(), document = base) => {
    const v = app.sync.versions.get(document),
      doc = openDocument(v.snapshot.document),
      next = commit(doc, change(currentProject(doc)), requestKey);
    return app.sync.publish(
      {episode: ep.id, device: ownerDevice, requestKey, base, snapshot: {...v.snapshot, document: packDocument(next)}},
      true,
    );
  };
  return {app, ep, seed, project, head, propose, call, http, ownerDevice, ownerEdit};
}
