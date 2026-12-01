import {z} from 'zod';
import {approvalPolicySchema} from './proposals';
import type {MailStorage} from './proposal-mailbox';
import {serviceBase} from './service-url';
import {sha256Hex} from './hash';
import type {Storage} from './app.contract.d.ts';
import {gate} from './gates';
import {stateFs} from './state-files';
export const policyEnvelope = z
  .object({
    showId: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    policy: approvalPolicySchema,
    supportedChecks: z.array(z.string()).max(20),
  })
  .strict();
const path = (source: string) => 'app:/data/approval-' + encodeURIComponent(source) + '.json';
const groupPath = (service: string, show: string) =>
  'app:/data/approval-show-' + sha256Hex(service) + '-' + show + '.json';
const saved = z.object({service: z.string(), envelope: policyEnvelope}).strict();
async function readGroup(storage: MailStorage, service: string, show: string) {
  try {
    const value = saved.parse(
      JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(groupPath(service, show)))),
    );
    if (value.service !== service || value.envelope.showId !== show)
      throw new Error('The saved approval rules belong to another service or show.');
    return value.envelope;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
/** All episode pointers consult the latest show policy, including while offline.
 * Publication shares the project lock with final automatic application. */
export async function cachePolicy(storage: MailStorage, source: string, service: string, value: unknown) {
  service = serviceBase(service);
  const envelope = policyEnvelope.parse(value),
    lock = await gate(storage, 'app:/data/project.lock', 'cachePolicy');
  try {
    const old = await readGroup(storage, service, envelope.showId);
    if (old?.revision === envelope.revision && JSON.stringify(old) !== JSON.stringify(envelope))
      throw new Error('The service returned different approval rules for the same revision.');
    const latest = old && old.revision > envelope.revision ? old : envelope;
    await stateFs(storage).atomicWriteFile(
      groupPath(service, envelope.showId),
      new TextEncoder().encode(JSON.stringify({service, envelope: latest})),
    );
    await stateFs(storage).atomicWriteFile(
      path(source),
      new TextEncoder().encode(JSON.stringify({source, service, envelope: latest})),
    );
    return latest;
  } finally {
    await lock.unlock();
  }
}
export async function cachedPolicy(storage: MailStorage, source: string, service: string) {
  service = serviceBase(service);
  try {
    const value = JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path(source))));
    if (value.source !== source || value.service !== service) return null;
    const envelope = policyEnvelope.parse(value.envelope);
    return readGroup(storage, service, envelope.showId);
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
export function policyView(source: string, envelope: z.infer<typeof policyEnvelope> | null, error = '') {
  const rule = envelope?.policy ?? {
    enabled: false,
    minimumConfidence: 1,
    maxChangedClips: 3,
    maxAffectedSeconds: 6,
    allowRemoval: false,
  };
  return {source, ok: !error, error, revision: envelope?.revision ?? 0, ...rule};
}
