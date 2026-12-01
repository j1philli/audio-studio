// Voice workshop and per-cast model controls.
// Part of the data module composed in app.ts.
import {
  changeVoiceWorkshop,
  editVoiceField,
  proposeVoice,
  readVoiceWorkshop,
  refreshVoiceWorkshop,
  retainVoiceAsset,
  sendVoiceIntent,
  uploadVoiceReference,
  voiceWorkshopView,
} from './voice-workshop';
import {api, syncHttp} from './app-service';
import {assertDraft, changeLibrary, readLibrary, selectedShow, setMember} from './production';
import {modelFields, readModelSchema, saveModelSchema, setModelControl} from './model-controls';
import type {Sources} from './app.contract.d.ts';
import {serviceBase} from './service-url';
import {refuse} from './reply';
export const voiceSources = {
  voiceWorkshop: async ([endpoint], _store, storage) =>
    voiceWorkshopView(await readVoiceWorkshop(storage, serviceBase(endpoint))),
  voiceRefresh: async ([endpoint, token], store, storage) => {
    try {
      const c = await syncHttp(endpoint, token, store);
      await refreshVoiceWorkshop(storage, c.service, c.http);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  voiceEdit: async ([endpoint, group, key, text, reset], _store, storage) => {
    try {
      await changeVoiceWorkshop(storage, serviceBase(endpoint), v => editVoiceField(v, group, key, text, reset));
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  voiceSelect: async ([endpoint, kind, id], _store, storage) => {
    try {
      await changeVoiceWorkshop(storage, serviceBase(endpoint), v => {
        if (kind === 'tool') return {...v, tool: id, args: {}, binding: '', parent: ''};
        if (kind === 'parent') {
          const item = v.items.find(i => i.id === id);
          if (!item?.verificationRequired || !item.prompt)
            throw new Error('Choose Fish’s verification-required receipt.');
          return {...v, tool: 'verify_voice_clone', args: {}, binding: '', reference: '', selected: '', parent: id};
        }
        if (kind === 'asset') {
          if (!v.assets.some(a => a.id === id)) throw new Error('Recording unavailable.');
          return {...v, selected: id, reference: ''};
        }
        if (kind === 'reference') {
          if (!v.items.some(i => i.reference === id)) throw new Error('Uploaded reference unavailable.');
          return {...v, reference: id};
        }
        if (kind === 'binding') return {...v, binding: id};
        throw new Error('Unknown voice selection.');
      });
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  voiceImport: async ([endpoint, path, name], _store, storage, native) => {
    try {
      if (!native?.available) throw new Error('Choose a recording in the native app.');
      const result = await native.later({op: 'import', path, maxSeconds: 120});
      if (result.error) throw new Error(String(result.error));
      await retainVoiceAsset(storage, serviceBase(endpoint), result, name);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  voiceUpload: async ([endpoint, token], store, storage, native) => {
    try {
      const c = await syncHttp(endpoint, token, store);
      await uploadVoiceReference(storage, c.service, c.http, native);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  voiceDraft: async ([endpoint, token], store, storage, native) => {
    try {
      const c = await syncHttp(endpoint, token, store);
      await proposeVoice(storage, c.service, c.http, native);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  voiceRetry: async ([endpoint, token], store, storage) => {
    try {
      const c = await syncHttp(endpoint, token, store),
        v = await readVoiceWorkshop(storage, c.service);
      if (!v.intent) throw new Error('There is no uncertain network request.');
      await sendVoiceIntent(storage, c.service, c.http, v.intent.path, JSON.parse(v.intent.body));
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  voiceDecision: async ([endpoint, token, id, approve, speaker, rights, actualSpeaker, prompt], store, storage) => {
    try {
      const c = await syncHttp(endpoint, token, store);
      await api(
        c.service,
        '/v1/fish/voice-operations/' + id + (approve ? '/approve' : '/cancel'),
        token,
        store,
        approve ? {speaker, rights, actualSpeaker, prompt} : {},
      );
      await refreshVoiceWorkshop(storage, c.service, c.http);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  modelControls: async ([show, draft], _store, storage) => {
    const library = await readLibrary(storage);
    if (library.selectedShow !== show || library.draft.id !== draft)
      return {
        showId: show,
        draftId: draft,
        schemaId: '',
        message: 'Open this draft before editing its model controls.',
        groups: [],
      };
    return {showId: show, draftId: draft, ...modelFields(await readModelSchema(storage), selectedShow(library).cast)};
  },
  refreshModelControls: async ([show, draft, endpoint, token], store, storage) => {
    try {
      assertDraft(await readLibrary(storage), show, draft);
      await saveModelSchema(storage, await api(endpoint, '/v1/provider-capabilities?provider=fish', token, store));
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  castModelControl: async ([show, draft, name, key, text, reset, stamp], _store, storage) => {
    try {
      const schema = await readModelSchema(storage);
      return changeLibrary(storage, stamp, l => {
        assertDraft(l, show, draft);
        const member = selectedShow(l).cast.find(c => c.name === name);
        if (!member) throw new Error('This speaker is not in the current show.');
        return setMember(l, name, 'options', JSON.stringify(setModelControl(schema, member, key, text, reset)));
      });
    } catch (e) {
      return refuse(e);
    }
  },
} satisfies Partial<Sources>;
