// Assistant context sharing, inbox refresh and proposal decisions.
// Part of the data module composed in app.ts.
import type {Storage, Store as SecretStore} from './app.contract.d.ts';
import {read, readDocument, validateAssets, withProject, writeDocument} from './app-document';
import {assertSource} from './navigation';
import {api, reviewConnection} from './app-service';
import {changeLibrary, readLibrary} from './production';
import {
  approvalDecision,
  assessmentSchema,
  autoApprovalSchema,
  contextProject,
  projectIdentity,
  proposalPlan,
  readAuthorization,
} from './proposals';
import {changeMailbox, decisionEntry, localDecision, mergeProposal, readMailbox} from './proposal-mailbox';
import {cachePolicy, cachedPolicy} from './approval-cache';
import {refreshAssistantInbox} from './assistant-inbox';
import {currentProject} from './model';
import {serviceBase} from './service-url';
import {errorMessage} from './reply';
import {mapConcurrent} from './net-retry';
export async function shareAgentContext(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  stamp: string,
) {
  const project = await read(storage);
  assertSource(project, source);
  if (!/^episode:[a-f0-9-]{36}$/i.test(source))
    throw new Error('Open a cloud episode before sharing its edit context with agents.');
  const connection = await reviewConnection(endpoint, token, store);
  const initialized = await changeLibrary(storage, stamp, l => l);
  if (!initialized.ok) throw new Error(initialized.error);
  const library = await readLibrary(storage);
  // Snapshot publication is explicit. Agents receive no keys or local waveform payloads.
  const context = await api(connection.base, '/v1/agent/contexts', connection.credential, store, {
    episode: source.slice(8),
    client: library.clientId,
    requestKey: projectIdentity(project),
    project: contextProject(project),
  });
  return {project, connection, library, context};
}
export async function refreshAgentInbox(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  stamp: string,
  /**
   * A live pull (members-live.contract): reads only. No context upload (it would announce a change and poke every
   * other device back) and no automatic approval (the Agents tab's own sync decides those, as before).
   */
  quiet = false,
) {
  const {connection, project} = quiet
    ? await (async () => {
        const project = await read(storage);
        assertSource(project, source);
        return {project, connection: await reviewConnection(endpoint, token, store)};
      })()
    : await shareAgentContext(storage, source, endpoint, token, store, stamp);
  const known = new Map((await readMailbox(storage, source)).entries.map(e => [e.proposal.id, e]));
  let before = Number.MAX_SAFE_INTEGER;
  while (true) {
    const page = await api(
      connection.base,
      `/v1/episodes/${source.slice(8)}/proposals?before=${before}`,
      connection.credential,
      store,
    );
    if (
      !Array.isArray(page.items) ||
      page.items.length > 100 ||
      !Number.isSafeInteger(page.next) ||
      page.next < 1 ||
      (page.next >= before && page.hasMore)
    )
      throw new Error('The service returned an invalid proposal page.');
    const toFetch: string[] = [];
    for (const summary of page.items) {
      if (typeof summary.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(summary.id))
        throw new Error('Invalid proposal identity.');
      const existing = known.get(summary.id);
      if (
        existing &&
        existing.service === connection.base &&
        existing.remote === summary.status &&
        summary.status !== 'authorized' &&
        !existing.authorization &&
        existing.proposal.label === summary.label &&
        existing.proposal.explanation === summary.explanation &&
        existing.proposal.revision === summary.revision &&
        existing.proposal.operations.length === summary.operationCount
      )
        continue;
      toFetch.push(summary.id);
    }
    if (toFetch.length) {
      const details = await mapConcurrent(toFetch, 6, id =>
        api(connection.base, `/v1/agent/proposals/${id}`, connection.credential, store),
      );
      const updated = await changeMailbox(storage, source, box =>
        details.reduce<typeof box>((acc, detail) => mergeProposal(acc, detail, connection.base), box),
      );
      known.clear();
      for (const entry of updated.entries) known.set(entry.proposal.id, entry);
    }
    if (!page.hasMore) break;
    before = page.next;
  }
  const rule = quiet
    ? null
    : await cachePolicy(
        storage,
        source,
        connection.base,
        await api(connection.base, `/v1/episodes/${source.slice(8)}/approval`, connection.credential, store),
      );
  const box = await readMailbox(storage, source);
  if (rule)
    for (const item of box.entries) {
      let eligibility: typeof item.eligibility;
      if (
        rule.policy.enabled &&
        item.remote === 'pending' &&
        !item.decision &&
        item.proposal.revision === project.revision &&
        item.proposal.base === projectIdentity(project)
      ) {
        const evidence = assessmentSchema.parse(
            await api(
              connection.base,
              `/v1/agent/proposals/${item.proposal.id}/assessment`,
              connection.credential,
              store,
            ),
          ),
          decision = approvalDecision(proposalPlan(project, item.proposal), rule.policy, evidence);
        eligibility = {
          policyRevision: rule.revision,
          policy: rule.policy,
          evidence,
          automatic: decision.automatic,
          reasons: decision.reasons.concat(evidence.reasons),
        };
        if (decision.automatic) {
          const grant = readAuthorization(
            await api(
              connection.base,
              `/v1/agent/proposals/${item.proposal.id}/auto-grant`,
              connection.credential,
              store,
              {policyRevision: rule.revision},
            ),
          );
          if (grant.proposalId !== item.proposal.id || grant.base !== item.proposal.base)
            throw new Error('The authorization names a different edit.');
          await changeMailbox(storage, source, current => ({
            ...current,
            entries: current.entries.map(e =>
              e.proposal.id === item.proposal.id ? {...e, remote: 'authorized', authorization: grant, eligibility} : e,
            ),
          }));
          continue;
        }
      }
      await changeMailbox(storage, source, current => ({
        ...current,
        entries: current.entries.map(e => (e.proposal.id === item.proposal.id ? {...e, eligibility} : e)),
      }));
    }
  await refreshAssistantInbox(storage, source, connection.base, before =>
    api(
      connection.base,
      `/v1/episodes/${source.slice(8)}/provider-tasks?before=${before}`,
      connection.credential,
      store,
    ),
  );
  return {ok: true, error: '', source};
}
export async function decideAgentProposal(
  storage: Storage,
  source: string,
  id: string,
  choice: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  automatic?: {grantId: string; policyRevision: number; kind: 'structural-level-v1'},
  deferAcknowledgement = false,
  beforeApply?: () => Promise<void>,
) {
  let locallySaved = false;
  try {
    if (!['accepted', 'rejected'].includes(choice)) throw new Error('Choose Accept or Reject.');
    const selected = choice as 'accepted' | 'rejected';
    const saved = await withProject(storage, async () => {
      const doc = await readDocument(storage);
      assertSource(currentProject(doc), source);
      const box = await readMailbox(storage, source),
        item = box.entries.find(e => e.proposal.id === id);
      if (!item) throw new Error('Download this proposal before deciding.');
      const library = await readLibrary(storage),
        result = localDecision(doc, item, selected, library.clientId, automatic);
      if (selected === 'accepted') await validateAssets(storage, currentProject(result.document));
      if (beforeApply) await beforeApply();
      // The history receipt is authoritative even if a later mailbox write fails.
      if (result.document !== doc) await writeDocument(storage, result.document);
      if (selected === 'accepted') locallySaved = true;
      await changeMailbox(storage, source, box => decisionEntry(box, id, result.decision, item.acknowledged));
      locallySaved = true;
      return {item, decision: result.decision};
    });
    if (deferAcknowledgement) return {ok: true, error: '', source};
    if (saved.item.acknowledged) return {ok: true, error: '', source};
    const connection = await reviewConnection(endpoint, token, store);
    if (connection.base !== saved.item.service)
      throw new Error('Reconnect to the service that supplied this proposal to acknowledge your saved decision.');
    await api(
      connection.base,
      `/v1/agent/proposals/${encodeURIComponent(id)}/decision`,
      connection.credential,
      store,
      saved.decision,
    );
    await changeMailbox(storage, source, box => decisionEntry(box, id, saved.decision, true));
    return {ok: true, error: '', source};
  } catch (error) {
    return {
      ok: locallySaved,
      error: locallySaved
        ? `Saved on this device. Service acknowledgement is pending. ${errorMessage(error)}`
        : errorMessage(error),
      source,
    };
  }
}
export async function acknowledgeAgentProposal(
  storage: Storage,
  source: string,
  id: string,
  endpoint: string,
  token: string,
  store: SecretStore,
) {
  try {
    const item = (await readMailbox(storage, source)).entries.find(e => e.proposal.id === id);
    if (!item?.decision) throw new Error('There is no saved local decision to acknowledge.');
    if (item.acknowledged) return {ok: true, error: '', source};
    const connection = await reviewConnection(endpoint, token, store);
    if (connection.base !== item.service)
      throw new Error('Reconnect to the original service to acknowledge this saved decision.');
    await api(connection.base, `/v1/agent/proposals/${id}/decision`, connection.credential, store, item.decision);
    await changeMailbox(storage, source, box => decisionEntry(box, id, item.decision, true));
    return {ok: true, error: '', source};
  } catch (e) {
    return {
      ok: false,
      error: `The local decision is retained. Service acknowledgement is pending. ${errorMessage(e)}`,
      source,
    };
  }
}
export async function applyAutomaticProposal(
  storage: Storage,
  source: string,
  id: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  ticket: number,
  native?: import('./app.contract.d.ts').NativeModule | null,
) {
  let at = 0,
    parked = false;
  try {
    if (!native?.available)
      throw new Error('Automatic acceptance requires the native audio owner. Review this proposal manually.');
    const item = (await readMailbox(storage, source)).entries.find(e => e.proposal.id === id);
    if (!item?.authorization || item.remote !== 'authorized' || item.service !== serviceBase(endpoint))
      throw new Error('Check proposals to download this edit’s exact authorization from its original service.');
    const rule = await cachedPolicy(storage, source, item.service);
    if (!rule || !rule.policy.enabled || rule.revision !== item.authorization.policyRevision)
      throw new Error('Your approval rules changed. Check the proposal again or review it manually.');
    const authorization = readAuthorization(item.authorization);
    if (authorization.proposalId !== id || authorization.base !== item.proposal.base)
      throw new Error('The authorization does not name this exact edit.');
    const document = await readDocument(storage),
      project = currentProject(document);
    assertSource(project, source);
    if (item.decision || document.states.some(s => s.agentProposal?.id === id))
      throw new Error('This proposal already has a retained decision.');
    proposalPlan(project, item.proposal);
    const grant = autoApprovalSchema.parse({
      grantId: authorization.grantId,
      policyRevision: authorization.policyRevision,
      kind: authorization.kind,
    });
    const result = await decideAgentProposal(
      storage,
      source,
      id,
      'accepted',
      endpoint,
      token,
      store,
      grant,
      true,
      async () => {
        const latest = await cachedPolicy(storage, source, item.service);
        if (!latest?.policy.enabled || latest.revision !== authorization.policyRevision)
          throw new Error('Your approval rules changed before this edit could apply. Review it manually.');
        const state = (await native.later({op: 'live', command: 'pause', source, ticket})) as {
          ok: boolean;
          source: string;
          playing: boolean;
          at: number;
        };
        if (!state.ok || state.source !== source || state.playing || !Number.isFinite(state.at))
          throw new Error('The active listening target changed. Automatic acceptance was skipped.');
        at = state.at;
        parked = true;
      },
    );
    return {...result, at, parked, ticket, id};
  } catch (e) {
    return {ok: false, error: errorMessage(e), source, at, parked, ticket, id};
  }
}
