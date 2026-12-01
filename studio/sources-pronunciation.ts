// Pronunciation choices, audio and research.
// Part of the data module composed in app.ts.
import {read} from './app-document';
import {assertSource} from './navigation';
import {
  changePronunciations,
  choosePronunciation,
  pronunciationView,
  readPronunciations,
  refreshPronunciations,
} from './pronunciation';
import {cachePronunciationAudio, readPronunciationAudio} from './pronunciation-audio';
import {api, syncHttp} from './app-service';
import {downloadAudioFiles, syncValueHash} from './sync-client';
import {refreshAgentInbox, shareAgentContext} from './app-agent';
import {assistantRequestKey} from './proposals';
import type {Sources} from './app.contract.d.ts';
import {serviceBase} from './service-url';
import {errorMessage, refuse} from './reply';
export const pronunciationSources = {
  preparePronunciationAudio: async ([source, endpoint, token, entry, alternative, index], store, storage, native) => {
    const blank = {ok: false, error: '', id: '', source};
    try {
      const p = await read(storage);
      assertSource(p, source);
      const service = serviceBase(endpoint),
        memory = await readPronunciations(storage, service, p.showId),
        item = memory?.base.pronunciations.find(e => e.id === entry),
        evidence = item?.alternatives.find(a => a.id === alternative)?.sources[index];
      if (!memory || !evidence?.audio) throw new Error('Retain an actual reference-audio URL first.');
      const cached = (await readPronunciationAudio(storage)).find(
        r =>
          r.source.audio === evidence.audio &&
          r.source.url === evidence.url &&
          r.term === item!.term &&
          r.rendering === item!.alternatives.find(a => a.id === alternative)!.rendering,
      );
      if (cached && native?.available) {
        try {
          const checked = await native.later({op: 'syncHash', src: cached.src, expectedHash: cached.audio.hash});
          if (checked.ok === true) return {...blank, ok: true, id: cached.id};
        } catch {}
      }
      const c = await syncHttp(endpoint, token, store),
        request = {
          show: memory.base.show,
          entry,
          alternative,
          source: index,
          requestKey: syncValueHash([memory.base.show, entry, alternative, index, evidence.audio]),
        },
        response = await c.http('/v1/pronunciation/audio', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(request),
          exactTimeout: 180000,
        }),
        value = await response.json();
      if (!response.ok) throw new Error(value.error ?? 'Could not retain reference audio.');
      await downloadAudioFiles(
        storage,
        [{src: value.src, hash: value.audio.hash, bytes: value.audio.bytes, duration: value.duration}],
        c.http,
        native,
      );
      const retained = await cachePronunciationAudio(storage, value);
      return {...blank, ok: true, id: retained.id};
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  attachPronunciationAudio: async ([source, endpoint, token, entry, alternative, index, url], store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      const service = serviceBase(endpoint),
        memory = await readPronunciations(storage, service, p.showId);
      if (!memory) throw new Error('Refresh the show’s evidence first.');
      if (memory.pending.length)
        throw new Error('Share or resolve the staged pronunciation choice before attaching new evidence.');
      const remote = await api(endpoint, '/v1/shows/' + memory.base.show + '/pronunciations', token, store),
        item = remote.pronunciations.find((e: any) => e.id === entry);
      if (remote.revision !== memory.base.revision) {
        await refreshPronunciations(storage, service, p.showId, remote);
        throw new Error('The show’s evidence changed. Review the refreshed source before attaching audio.');
      }
      if (!item) throw new Error('This term is absent from the current show memory.');
      const updated = {
          ...item,
          alternatives: item.alternatives.map((a: any) =>
            a.id === alternative
              ? {...a, sources: a.sources.map((s: any, i: number) => (i === index ? {...s, audio: url} : s))}
              : a,
          ),
        },
        result = await api(endpoint, '/v1/shows/' + memory.base.show + '/pronunciations', token, store, {
          expectedRevision: remote.revision,
          requestKey: 'audio:' + syncValueHash([remote.revision, entry, alternative, index, url]),
          entry: updated,
        });
      await refreshPronunciations(storage, service, p.showId, result);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  pronunciations: async ([source, endpoint], _store, storage) => {
    const p = await read(storage);
    assertSource(p, source);
    return pronunciationView(await readPronunciations(storage, serviceBase(endpoint), p.showId));
  },
  refreshPronunciations: async ([source, endpoint, token], store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      if (!source.startsWith('episode:'))
        throw new Error('Create a cloud episode to connect its shared show pronunciation memory.');
      const episode = await api(endpoint, '/v1/episodes/' + source.slice(8), token, store),
        value = await api(endpoint, '/v1/shows/' + episode.show.id + '/pronunciations', token, store);
      await refreshPronunciations(storage, serviceBase(endpoint), p.showId, value);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  choosePronunciation: async ([source, endpoint, id, chosen], _store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      await choosePronunciation(storage, serviceBase(endpoint), p.showId, id, chosen);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  sharePronunciation: async ([source, endpoint, token, id, resolution], store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      const service = serviceBase(endpoint),
        local = await readPronunciations(storage, service, p.showId),
        pending = local?.pending.find(v => v.entry === id);
      if (!local || !pending) throw new Error('Choose a retained pronunciation first.');
      const remote = await api(endpoint, '/v1/shows/' + local.base.show + '/pronunciations', token, store),
        entry = remote.pronunciations.find((e: any) => e.id === id),
        conflict =
          !entry ||
          entry.chosen !== pending.before.chosen ||
          !entry.alternatives.some((a: any) => a.id === pending.chosen);
      if (resolution === 'cloud') {
        await changePronunciations(storage, service, p.showId, v => {
          if (!v) throw new Error('Memory unavailable.');
          return {...v, pending: v.pending.filter(i => i.entry !== id), base: remote, remote: null};
        });
        return {ok: true, error: ''};
      }
      if (conflict && resolution !== 'device') {
        await refreshPronunciations(storage, service, p.showId, remote);
        throw new Error(
          'The cloud choice changed. Compare it below, then keep this device’s choice or use the cloud choice.',
        );
      }
      if (!entry || !entry.alternatives.some((a: any) => a.id === pending.chosen))
        throw new Error('The chosen evidence is absent from the cloud. Retain its evidence before sharing.');
      const result = await api(endpoint, '/v1/shows/' + local.base.show + '/pronunciations', token, store, {
        expectedRevision: remote.revision,
        requestKey: 'choice:' + syncValueHash([remote.revision, id, pending.chosen]),
        entry: {...entry, chosen: pending.chosen},
      });
      await changePronunciations(storage, service, p.showId, v => {
        if (!v) throw new Error('Memory unavailable.');
        return {
          ...v,
          base: result,
          pending: v.pending.filter(i => i.entry !== id || i.chosen !== pending.chosen),
          remote: null,
        };
      });
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  // R3: the owner's switch for agent pronunciation choices (POST /v1/shows/:id/settings).
  setAgentPronunciationChoices: async ([source, endpoint, token, allowed], store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      if (!source.startsWith('episode:'))
        throw new Error('Create a cloud episode to connect its shared show pronunciation memory.');
      const episode = await api(endpoint, '/v1/episodes/' + source.slice(8), token, store);
      await api(endpoint, '/v1/shows/' + episode.show.id + '/settings', token, store, {
        agentsMaySelectPronunciations: allowed,
      });
      const value = await api(endpoint, '/v1/shows/' + episode.show.id + '/pronunciations', token, store);
      await refreshPronunciations(storage, serviceBase(endpoint), p.showId, value);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  requestPronunciationResearch: async ([source, term, locale, meaning, endpoint, token, stamp], store, storage) => {
    try {
      const {project, connection, context, library} = await shareAgentContext(
        storage,
        source,
        endpoint,
        token,
        store,
        stamp,
      );
      await api(connection.base, '/v1/provider-tasks', connection.credential, store, {
        context: context.id,
        provider: 'openai',
        operation: 'research',
        requestKey: assistantRequestKey(
          project,
          JSON.stringify(['pronunciation', term, locale, meaning]),
          library.clientId,
        ),
        input: {term, locale, meaning},
      });
      await refreshAgentInbox(storage, source, endpoint, token, store, stamp);
      return {ok: true, error: '', source};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source};
    }
  },
  retainPronunciationResearch: async ([source, id, endpoint, token], store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      const task = await api(endpoint, '/v1/provider-tasks/' + id, token, store);
      if ('episode:' + task.source?.episode !== source) throw new Error('This research belongs to another episode.');
      const result = await api(endpoint, '/v1/provider-tasks/' + id + '/retain-pronunciation', token, store, {});
      await refreshPronunciations(storage, serviceBase(endpoint), p.showId, result);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
} satisfies Partial<Sources>;
