import {changeLibrary, fishBudget} from './production';
// Provider settings, work and tasks.
// Part of the data module composed in app.ts.
import {cacheProviderTask, providerAttempt, providerTaskView} from './provider-tasks';
import {api, dated, saveProviderAvailability} from './app-service';
import {refreshAssistantInbox} from './assistant-inbox';
import {providerBudget} from './provider-budget';
import {readProviderWork, refreshProviderWork} from './provider-work';
import type {Sources} from './app.contract.d.ts';
import {serviceBase} from './service-url';
import {errorMessage, refuse} from './reply';
import {fishCredits, providerRows} from './provider-settings';
export const providerSources = {
  requestProviderAgain: async ([source, id, endpoint, token], store, storage) => {
    try {
      const attempt = await providerAttempt(storage, source, id),
        next = await api(endpoint, `/v1/provider-tasks/${id}/again`, token, store, {attempt});
      await cacheProviderTask(storage, source, next.id, next);
      await refreshAssistantInbox(storage, source, serviceBase(endpoint), before =>
        api(endpoint, `/v1/episodes/${source.slice(8)}/provider-tasks?before=${before}`, token, store),
      );
      return {ok: true, error: '', source, id, next: next.id};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source, id, next: ''};
    }
  },
  settleProviderTask: async ([source, id, endpoint, token, amount, reference], store, storage) => {
    try {
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Choose a provider task.');
      const before = await api(endpoint, `/v1/provider-tasks/${id}`, token, store);
      if ('episode:' + before.source?.episode !== source) throw new Error('This task belongs to another episode.');
      const result = await api(endpoint, `/v1/provider-tasks/${id}/settle`, token, store, {
        charged: providerBudget(amount),
        reference: reference.trim(),
      });
      await cacheProviderTask(storage, source, id, result);
      await saveProviderAvailability(storage, await api(endpoint, '/v1/providers', token, store));
      return {ok: true, error: '', source, id, next: ''};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source, id, next: ''};
    }
  },
  providerWork: async ([endpoint], _store, storage) => readProviderWork(storage, serviceBase(endpoint)),
  refreshProviderWork: async ([endpoint, token, older], store, storage) => {
    try {
      const base = serviceBase(endpoint);
      await refreshProviderWork(storage, base, older, before =>
        api(base, `/v1/provider-tasks?before=${before}`, token, store),
      );
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  providerTask: async ([source, id, page], _store, storage) => providerTaskView(storage, source, id, page),
  refreshProviderTask: async ([source, id, endpoint, token, operation], store, storage) => {
    try {
      if (!['refresh', 'recover', 'cancel'].includes(operation)) throw new Error('Choose a task action.');
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Choose a provider task.');
      const before = await api(endpoint, `/v1/provider-tasks/${id}`, token, store);
      if ('episode:' + before.source?.episode !== source) throw new Error('This task belongs to another episode.');
      const result =
        operation !== 'refresh'
          ? await api(endpoint, `/v1/provider-tasks/${id}/${operation}`, token, store, {})
          : before;
      await cacheProviderTask(storage, source, id, result);
      return {ok: true, error: '', source, id, next: ''};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source, id, next: ''};
    }
  },
  // DEV-42 Check key: the Fish entry from the cached provider status (`account=cached`: no Fish balance read), so
  // checking the key never contacts Fish. The key itself is never returned by the service.
  checkFishApiKey: async ([endpoint, token], store) => {
    try {
      const status = await api(endpoint, '/v1/providers?account=cached', token, store),
        fish = (Array.isArray(status.providers) ? status.providers : []).find((p: any) => p?.provider === 'fish');
      if (!fish || (fish.fishProvider !== 'mcp' && fish.fishProvider !== 'api'))
        throw new Error('This service has no Fish HTTP API settings. Update the service first.');
      return {
        ok: true,
        error: '',
        configured: fish.apiKeyConfigured === true,
        source: fish.apiKeySource === 'ui' || fish.apiKeySource === 'env' ? fish.apiKeySource : '',
        problem: typeof fish.apiKeyError === 'string' ? fish.apiKeyError : '',
      };
    } catch (e) {
      return {ok: false, error: errorMessage(e), configured: false, source: '', problem: ''};
    }
  },
  refreshServiceSettings: async ([endpoint, token], store, storage) => {
    try {
      await saveProviderAvailability(storage, await api(endpoint, '/v1/providers', token, store));
      // The Fish row on Providers reads the saved connection, so a refresh after fish.audio sign-in shows it.
      const status = await api(endpoint, '/v1/status?jobs=0', token, store);
      const saved = await changeLibrary(storage, '', l => ({
        ...l,
        connected: status.connected === true,
        ...fishBudget(status),
      }));
      if (!saved.ok) throw new Error(saved.error);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  providerSettings: async ([endpoint], store) => {
    try {
      const {result, date} = await dated(endpoint, '/v1/providers', '', store);
      return {ok: true, error: '', revision: Number(result.revision) || 0, providers: providerRows(result, date)};
    } catch (e) {
      return {ok: false, error: errorMessage(e), revision: 0, providers: []};
    }
  },
  // Refresh on the Fish account: the service reads get_credit_balance again instead of its 60 s copy.
  refreshFishAccount: async ([endpoint, token], store, storage) => {
    try {
      await saveProviderAvailability(storage, await api(endpoint, '/v1/providers?refresh=fish', token, store));
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  // Disconnect forgets the service's Fish sign-in; receipts and jobs stay. The library's copy follows.
  disconnectFish: async ([endpoint, token], store, storage) => {
    try {
      const result = await api(endpoint, '/v1/fish/disconnect', token, store, {});
      if (result.connected !== false) throw new Error('The service didn’t disconnect Fish Audio. Try again.');
      const saved = await changeLibrary(storage, '', l => ({...l, connected: false}));
      if (!saved.ok) throw new Error(saved.error);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  saveProviderSettings: async (
    [endpoint, token, revision, provider, keyAction, key, capText, fishProvider],
    store,
    storage,
  ) => {
    try {
      if (!['fish', 'openai', 'xai'].includes(provider) || !['keep', 'remove', 'replace'].includes(keyAction))
        throw new Error('Choose a provider and key action.');
      // Fish's key is its optional HTTP API key (DEV-42); its limit is in credits. `fishProvider` is the global
      // path to save ("mcp" or "api"), or empty to leave it (a service without the API path takes neither).
      if (fishProvider !== '' && (provider !== 'fish' || !['mcp', 'api'].includes(fishProvider)))
        throw new Error('Choose how Fish voices are sent.');
      const status = await api(endpoint, '/v1/providers/settings', token, store, {
        expectedRevision: revision,
        provider,
        key: keyAction === 'replace' ? {action: keyAction, value: key} : {action: keyAction},
        cap: provider === 'fish' ? fishCredits(capText) : providerBudget(capText),
        ...(fishProvider ? {fishProvider} : {}),
      });
      await saveProviderAvailability(storage, status);
      // A Fish limit save is read by Generate at once (production refreshes after it), not at the next status read.
      const row = provider === 'fish' && fishRowLimit(status);
      if (row) {
        const saved = await changeLibrary(storage, '', l => ({...l, ...row}));
        if (!saved.ok) throw new Error(saved.error);
      }
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
} satisfies Partial<Sources>;

/** The saved Fish limit from a provider list: a null cap is No limit; else what is left under it. */
function fishRowLimit(status: any): {remaining: number; unlimited: boolean} | null {
  const fish = (Array.isArray(status.providers) ? status.providers : []).find((p: any) => p?.provider === 'fish');
  if (!fish) return null;
  if (fish.cap === null) return {remaining: 0, unlimited: true};
  if (typeof fish.available !== 'number' || !Number.isFinite(fish.available)) return null;
  return {remaining: Math.max(0, fish.available), unlimited: false};
}
