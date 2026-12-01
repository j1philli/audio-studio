// Transcription of recordings.
// Part of the data module composed in app.ts.
import {read, readDocument} from './app-document';
import {assertSource} from './navigation';
import {cacheTranscription, readTranscription, transcriptionBinding, transcriptionView} from './transcription';
import {api, syncHttp} from './app-service';
import {cacheProviderTask, providerAttempt} from './provider-tasks';
import {refreshAgentInbox, shareAgentContext} from './app-agent';
import {assistantRequestKey, projectIdentity} from './proposals';
import {currentProject} from './model';
import {decodeCloudBranch, prepareSync, publishSync, readCloudBranch, readSync} from './sync-client';
import {readReview} from './app-review';
import type {Sources} from './app.contract.d.ts';
import {errorMessage, refuse} from './reply';
export const transcriptionSources = {
  transcriptionRecordings: async ([source], _store, storage) => {
    const p = await read(storage);
    if (p.src !== source) return {source, items: []};
    const used = new Set(p.segments.filter(c => c.role !== 'music' && c.role !== 'sound').map(c => c.assetId));
    return {
      source,
      items: p.assets
        .filter(a => used.has(a.id))
        .map(a => ({
          id: a.id,
          label:
            p.segments
              .filter(c => c.assetId === a.id)
              .map(c => c.speaker)
              .filter((v, i, x) => x.indexOf(v) === i)
              .join(', ') || a.id,
          duration: a.duration,
        })),
    };
  },
  transcriptionStatus: async ([source, page, _revision], _store, storage) => {
    const p = await read(storage);
    assertSource(p, source);
    const group = await readTranscription(storage, source);
    return transcriptionView(group, page, p, group ? await transcriptionBinding(storage, group.id) : '');
  },
  retryTranscription: async ([source, id, endpoint, token], store, storage) => {
    try {
      const previous = await readTranscription(storage, source);
      if (!previous || !previous.chunks.some(c => c.id === id))
        throw new Error('Choose a task in this retained recording.');
      const task = await api(endpoint, '/v1/provider-tasks/' + id, token, store);
      await cacheProviderTask(storage, source, id, task);
      const attempt = await providerAttempt(storage, source, id);
      await api(endpoint, '/v1/transcriptions/' + previous.id + '/retry', token, store, {task: id, attempt});
      await cacheTranscription(
        storage,
        source,
        await api(endpoint, '/v1/transcriptions/' + previous.id + '?all=true', token, store),
      );
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  refreshTranscription: async ([source, endpoint, token], store, storage) => {
    try {
      const previous = await readTranscription(storage, source);
      if (!previous) throw new Error('Request a recording transcript first.');
      await cacheTranscription(
        storage,
        source,
        await api(endpoint, '/v1/transcriptions/' + previous.id + '?all=true', token, store),
      );
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  requestTranscription: async (
    [source, recording, provider, reference, endpoint, token, stamp],
    store,
    storage,
    native,
  ) => {
    try {
      if (!['openai', 'xai'].includes(provider)) throw new Error('Choose a transcription provider.');
      if (!native?.available) throw new Error('Use the native app to verify and share the source audio.');
      const {project, connection, context, library} = await shareAgentContext(
          storage,
          source,
          endpoint,
          token,
          store,
          stamp,
        ),
        asset = project.assets.find(a => a.id === recording);
      if (!asset) throw new Error('Choose a recording in this episode.');
      const expected = projectIdentity(project),
        syncConnection = await syncHttp(endpoint, token, store),
        doc = await readDocument(storage);
      if (projectIdentity(currentProject(doc)) !== expected)
        throw new Error('The episode changed. Request its latest recording.');
      const sync = await readSync(storage, syncConnection.service, source);
      let version = '';
      for (const candidate of [
        ...new Set([sync.head, sync.base, ...(sync.mergeParents ?? [])].filter((v): v is string => !!v)),
      ]) {
        try {
          const cached = await readCloudBranch(storage, candidate, source);
          if (projectIdentity((await decodeCloudBranch(cached)).project) === expected) {
            version = candidate;
            break;
          }
        } catch {}
      }
      if (!version) {
        if (sync.pending)
          throw new Error(
            'Finish or resolve the saved cloud package before preparing a separate transcription source.',
          );
        await prepareSync(
          storage,
          syncConnection.service,
          source,
          doc,
          await readReview(storage, source),
          'Recording source for transcription',
          syncConnection.http,
          native,
        );
        version = (await publishSync(storage, syncConnection.service, source, syncConnection.http, native, true))
          .version;
      }
      const branch = await readCloudBranch(storage, version, source);
      if (projectIdentity((await decodeCloudBranch(branch)).project) !== expected)
        throw new Error(
          'A different snapshot was pending. It is retained; request transcription again from the current episode.',
        );
      if (projectIdentity(await read(storage)) !== expected)
        throw new Error(
          'The episode changed during upload. Your source archive is retained; request its latest recording.',
        );
      const media = branch.snapshot.media.find(m => m.src === asset.src);
      if (!media) throw new Error('The source archive lacks the selected recording.');
      const group = await api(connection.base, '/v1/transcriptions', connection.credential, store, {
        context: context.id,
        provider,
        version: branch.version,
        src: asset.src,
        hash: media.hash,
        reference,
        requestKey: assistantRequestKey(
          project,
          JSON.stringify(['recording-transcription', provider, asset.src, media.hash, reference]),
          library.clientId,
        ),
      });
      await cacheTranscription(
        storage,
        source,
        await api(connection.base, '/v1/transcriptions/' + group.id + '?all=true', connection.credential, store),
        project,
      );
      await refreshAgentInbox(storage, source, endpoint, token, store, stamp);
      return {ok: true, error: '', source};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source};
    }
  },
} satisfies Partial<Sources>;
