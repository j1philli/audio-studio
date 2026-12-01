// Signal-quality checks.
// Part of the data module composed in app.ts.
import {read, readDocument, validateAssets, withProject} from './app-document';
import {currentProject, renderSpec} from './model';
import {assertSource} from './navigation';
import {wavesFor} from './app-audition';
import {keepSignalCheck, qualityPlan, qualityRecord, qualityView, serviceCheckView} from './quality';
import {api} from './app-service';
import {stableJSON} from './stable-json';
import type {Sources} from './app.contract.d.ts';
import {errorMessage, refuse} from './reply';
import {stateFs} from './state-files';
export const qualitySources = {
  qualityWave: async ([source, revision], _store, storage) => {
    const blank = {ok: false, error: '', owner: 'quality:' + source, lanes: []};
    try {
      const doc = await readDocument(storage),
        project = currentProject(doc);
      assertSource(project, source);
      if (project.revision !== revision) throw new Error('The mix changed.');
      return {...blank, ok: true, lanes: await wavesFor(storage, doc, renderSpec(project), project, 0, 0, [])};
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  qualityProgress: async ([request], _store, _storage, native) =>
    native?.available
      ? ((await native.later({op: 'qualityProgress', request})) as {active: boolean; fraction: number})
      : {active: false, fraction: 0},
  qualityStatus: async ([source, _revision], _store, storage) => {
    const project = await read(storage);
    assertSource(project, source);
    let record = null;
    try {
      record = qualityRecord.parse(
        JSON.parse(
          new TextDecoder().decode(
            await stateFs(storage).readFile('app:/data/quality-' + encodeURIComponent(source) + '.json'),
          ),
        ),
      );
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') throw e;
    }
    return qualityView(project, record);
  },
  measureQuality: async (
    [source, revision, silenceDBFS, minimumSilence, request, created],
    _store,
    storage,
    native,
  ) => {
    try {
      if (!native?.available) throw new Error('Audio checks require the native app.');
      const project = await read(storage);
      assertSource(project, source);
      if (project.revision !== revision) throw new Error('The mix changed. Check its latest state.');
      await validateAssets(storage, project);
      const plan = await qualityPlan(project),
        result = await native.later({
          op: 'quality',
          spec: plan.spec,
          silenceDBFS,
          minimumSilence,
          request,
          canonicalPlan: stableJSON(plan.spec),
        });
      if (result.ok !== true) throw new Error(String(result.error ?? 'Audio check failed.'));
      return await withProject(storage, async () => {
        const latest = await read(storage);
        assertSource(latest, source);
        const record = await keepSignalCheck(latest, result, plan.hash, created);
        await stateFs(storage).atomicWriteFile(
          'app:/data/quality-' + encodeURIComponent(source) + '.json',
          new TextEncoder().encode(JSON.stringify(record)),
        );
        return {ok: true, error: ''};
      });
    } catch (e) {
      return refuse(e);
    }
  },
  // The service's stored line checks and mix audit for a cloud episode (W12), as Review rows.
  serviceChecks: async ([source, endpoint], store, storage) => {
    const blank = {
      available: false,
      error: '',
      lineSummary: '',
      auditSummary: '',
      rows: [],
      nameSummary: '',
      nameRows: [],
    };
    if (!source.startsWith('episode:')) return blank;
    try {
      const project = await read(storage);
      assertSource(project, source);
      const payload = await api(endpoint, `/v1/episodes/${source.slice(8)}/checks`, '', store);
      return {...blank, ...serviceCheckView(project, payload ?? {})};
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  cancelQuality: async ([request], _store, _storage, native) =>
    native?.available
      ? ((await native.later({op: 'qualityCancel', request})) as {ok: boolean; error: string})
      : {ok: false, error: 'Audio checks require the native app.'},
} satisfies Partial<Sources>;
