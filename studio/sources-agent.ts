// Assistant inbox, agent connections, proposals and approval policy.
// Part of the data module composed in app.ts.
import {
  acknowledgeAgentProposal,
  applyAutomaticProposal,
  decideAgentProposal,
  refreshAgentInbox,
  shareAgentContext,
} from './app-agent';
import {cachePolicy, cachedPolicy, policyView} from './approval-cache';
import {api} from './app-service';
import {changeMailbox, mailboxView, readMailbox} from './proposal-mailbox';
import {readAssistantDraft, readAssistantInbox, rememberAssistantRequest, saveAssistantDraft} from './assistant-inbox';
import {assistantRequestKey} from './proposals';
import {
  agentAccessLabel,
  agentIssueError,
  agentResources,
  agentShowChoices,
  type AgentConnectionView,
} from './agent-access';
import {readDocument} from './app-document';
import type {Sources} from './app.contract.d.ts';
import {serviceBase} from './service-url';
import {errorMessage, refuse} from './reply';
/** Where a proposal came from, as a caption on its card: the assistant (with what this device asked), or nothing when its agent isn't known here. */
function proposalOrigin(task?: {request: string}) {
  if (!task) return '';
  const r = task.request.trim();
  return r ? `From the assistant · you asked: “${r.length > 120 ? r.slice(0, 120) + '…' : r}”` : 'From the assistant';
}
export const agentSources = {
  acknowledgeAgentProposal: async ([source, id, endpoint, token], store, storage) =>
    acknowledgeAgentProposal(storage, source, id, endpoint, token, store),
  approvalPolicy: async ([source, endpoint], store, storage) => {
    const base = serviceBase(endpoint);
    try {
      if (!/^episode:[a-f0-9-]{36}$/i.test(source))
        throw new Error('Open a cloud episode to configure its show approval rules.');
      const rule = await cachePolicy(
        storage,
        source,
        base,
        await api(base, `/v1/episodes/${source.slice(8)}/approval`, '', store),
      );
      return policyView(source, rule);
    } catch (e) {
      return policyView(source, await cachedPolicy(storage, source, base), errorMessage(e));
    }
  },
  saveApprovalPolicy: async (
    [source, endpoint, token, revision, enabled, confidence, clips, seconds, allowRemoval],
    store,
    storage,
  ) => {
    try {
      if (!/^episode:[a-f0-9-]{36}$/i.test(source)) throw new Error('Choose a cloud episode.');
      if ([confidence, clips, seconds].some(v => !v.trim() || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(v.trim())))
        throw new Error('Enter explicit numeric approval limits.');
      if (Number(confidence) < 0 || Number(confidence) > 100)
        throw new Error('Use a confidence percentage between 0 and 100.');
      const value = {
        expectedRevision: revision,
        policy: {
          enabled,
          minimumConfidence: 1,
          maxChangedClips: Number(clips),
          maxAffectedSeconds: Number(seconds),
          allowRemoval: false,
        },
      };
      const rule = await cachePolicy(
        storage,
        source,
        serviceBase(endpoint),
        await api(endpoint, `/v1/episodes/${source.slice(8)}/approval`, token, store, value),
      );
      await changeMailbox(storage, source, box => ({
        ...box,
        entries: box.entries.map(e =>
          e.decision
            ? e
            : {
                ...e,
                authorization: undefined,
                remote: e.remote === 'authorized' ? 'pending' : e.remote,
                eligibility: undefined,
              },
        ),
      }));
      return {ok: true, error: '', source};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source};
    }
  },
  applyAutomaticProposal: async ([source, id, endpoint, token, ticket], store, storage, native) =>
    applyAutomaticProposal(storage, source, id, endpoint, token, store, ticket, native),
  assistantDraft: async ([source], _store, storage) => readAssistantDraft(storage, source),
  saveAssistantDraft: async ([source, text, version], _store, storage) => {
    try {
      await saveAssistantDraft(storage, source, text, version);
      return {ok: true, error: '', source};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source};
    }
  },
  assistantInbox: async ([source], _store, storage) => readAssistantInbox(storage, source),
  askAssistant: async ([source, prompt, endpoint, token, stamp], store, storage) => {
    try {
      if (!prompt.trim() || prompt.length > 8000) throw new Error('Describe the edit in up to 8,000 characters.');
      const {project, connection, context, library} = await shareAgentContext(
        storage,
        source,
        endpoint,
        token,
        store,
        stamp,
      );
      const task = await api(connection.base, '/v1/provider-tasks', connection.credential, store, {
        context: context.id,
        provider: 'openai',
        operation: 'assistant',
        requestKey: assistantRequestKey(project, prompt, library.clientId),
        input: {prompt},
      });
      if (typeof task?.id === 'string') await rememberAssistantRequest(storage, source, task.id, prompt);
      await refreshAgentInbox(storage, source, endpoint, token, store, stamp);
      return {ok: true, error: '', source};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source};
    }
  },
  agentConnections: async ([endpoint], store) => {
    try {
      const [list, library] = await Promise.all([
        api(endpoint, '/v1/agent-connections', '', store),
        api(endpoint, '/v1/library', '', store).catch(() => null),
      ]);
      const shows = agentShowChoices(library);
      return {
        ok: true,
        error: '',
        items: list.connections.map((c: AgentConnectionView) => ({
          id: c.id,
          label: c.label,
          scopes: c.scopes,
          created: c.created,
          expires: c.expires,
          revoked: c.revoked,
          access: agentAccessLabel(c.resources, shows),
          autoApply: c.autoApply !== false,
          autoApplyKnown: typeof c.autoApply === 'boolean',
        })),
        shows,
      };
    } catch (e) {
      return {ok: false, error: errorMessage(e), items: [], shows: []};
    }
  },
  issueAgentConnection: async ([endpoint, token, label, generate, selected, shows, episodes], store) => {
    try {
      const issued = await api(endpoint, '/v1/agent-connections', token, store, {
        label,
        scopes: generate ? ['read', 'propose', 'generate'] : ['read', 'propose'],
        days: 30,
        resources: agentResources(selected, shows, episodes),
      });
      return {
        ok: true,
        error: '',
        token: issued.token,
        id: issued.connection?.id ?? '',
        expires: issued.connection?.expires ?? 0,
      };
    } catch (e) {
      return {ok: false, error: agentIssueError(e), token: '', id: '', expires: 0};
    }
  },
  /** "Apply its edits automatically" for one agent connection. */
  setAgentAutoApply: async ([endpoint, token, id, on], store) => {
    try {
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Choose an agent connection.');
      await api(endpoint, `/v1/agent-connections/${id}/settings`, token, store, {autoApply: on});
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  revokeAgentConnection: async ([endpoint, token, id], store) => {
    try {
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Choose an agent connection.');
      await api(endpoint, `/v1/agent-connections/${id}/revoke`, token, store, {});
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  agentInbox: async ([source], _store, storage) => {
    const box = await readMailbox(storage, source);
    for (const item of box.entries) {
      if (!item.authorization) continue;
      const rule = await cachedPolicy(storage, source, item.service);
      if (!rule?.policy.enabled || rule.revision !== item.authorization.policyRevision) item.authorization = undefined;
    }
    const view = mailboxView(await readDocument(storage), box),
      asked = (await readAssistantInbox(storage, source)).items;
    return {
      ...view,
      items: view.items.map(p => ({...p, origin: proposalOrigin(asked.find(t => t.proposalId === p.id))})),
    };
  },
  syncAgentInbox: async ([source, endpoint, token, stamp, quiet], store, storage) => {
    try {
      return await refreshAgentInbox(storage, source, endpoint, token, store, stamp, quiet);
    } catch (e) {
      return {ok: false, error: errorMessage(e), source};
    }
  },
  decideAgentProposal: async ([source, id, choice, endpoint, token], store, storage) =>
    decideAgentProposal(storage, source, id, choice, endpoint, token, store),
} satisfies Partial<Sources>;
