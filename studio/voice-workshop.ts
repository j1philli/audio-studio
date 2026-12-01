/** Owner-reviewed Fish voice work; immutable network intents survive a lost reply. */
import {z} from 'zod';
import {peakList} from './peak-list';
import type {Storage, NativeModule} from './app.contract.d.ts';
import type {SyncHttp} from './sync-client';
import {syncValueHash} from './sync-client';
import {modelField} from './model-controls';
import {peakBins, type Asset} from './model';
import {gate} from './gates';
import {stateFs} from './state-files';
const operation = z
  .object({
    id: z.string().uuid(),
    kind: z.string(),
    tool: z.string(),
    status: z.string(),
    error: z.string(),
    voiceId: z.string(),
    verificationRequired: z.boolean(),
    verified: z.boolean(),
    prompt: z.string(),
    reference: z.string(),
    references: z
      .array(
        z.object({
          id: z.string(),
          hash: z.string(),
          duration: z.number(),
          label: z.string().default('Reference recording'),
        }),
      )
      .default([]),
    receipt: z.string(),
    settings: z.string().default(''),
    result: z.string(),
    consented: z.boolean(),
  })
  .passthrough();
const asset = z.object({
  id: z.string().uuid(),
  src: z.string().regex(/^app:\/data\/recordings\/[a-f0-9-]+\.wav$/i),
  duration: z.number().positive().max(120),
  peaks: peakList(1, 1200),
  name: z.string().max(200),
});
const state = z.object({
  tools: z.array(z.any()).max(20),
  tool: z.string(),
  args: z.record(z.unknown()),
  uploadArgs: z.record(z.unknown()),
  binding: z.string(),
  reference: z.string(),
  parent: z.string(),
  assets: z.array(asset).max(100),
  selected: z.string(),
  items: z.array(operation).max(100),
  next: z.number().int().positive().default(1),
  intent: z.object({key: z.string().min(1).max(128), body: z.string(), path: z.string()}).nullable(),
});
type State = z.infer<typeof state>;
const file = (service: string) => 'app:/data/voice-workshop-' + syncValueHash(service) + '.json';
const blank = (): State => ({
  tools: [],
  tool: 'create_voice_clone',
  args: {},
  uploadArgs: {},
  binding: '',
  reference: '',
  parent: '',
  assets: [],
  selected: '',
  items: [],
  next: 1,
  intent: null,
});
export async function readVoiceWorkshop(storage: Storage, service: string): Promise<State> {
  try {
    return state.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(file(service)))));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return blank();
    throw e;
  }
}
export async function changeVoiceWorkshop(
  storage: Storage,
  service: string,
  change: (v: State) => State | Promise<State>,
) {
  const lock = await gate(storage, file(service) + '.lock');
  try {
    const next = state.parse(await change(await readVoiceWorkshop(storage, service)));
    await stateFs(storage).atomicWriteFile(file(service), new TextEncoder().encode(JSON.stringify(next)));
    return next;
  } finally {
    await lock.unlock();
  }
}
function pointers(schema: any, path = '', depth = 0): {id: string; label: string}[] {
  if (depth > 4) return [];
  if (schema?.type === 'array') return pointers(schema.items, path + '/0', depth + 1);
  if (schema?.properties)
    return Object.entries(schema.properties).flatMap(([key, value]) =>
      pointers(value, path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'), depth + 1),
    );
  return schema?.type === 'string' &&
    (/audio|reference|sample|recording/i.test(path + ' ' + (schema.description ?? '')) || schema.format === 'uri')
    ? [{id: path, label: schema.title ?? path.split('/').slice(1).join(' · ')}]
    : [];
}
export function voiceWorkshopView(value: State) {
  const tool = value.tools.find(t => t.name === value.tool),
    upload = value.tools.find(t => t.name === 'get_upload_url'),
    bindings = pointers(tool?.inputSchema),
    bound = value.binding || bindings[0]?.id || '',
    parent = value.items.find(i => i.id === value.parent);
  const fields = (schema: any, args: Record<string, unknown>, isUpload: boolean) =>
    Object.entries(schema?.properties ?? {})
      .filter(
        ([key]) =>
          !['__proto__', 'constructor', 'prototype'].includes(key) &&
          !(
            !isUpload &&
            (bound === '/' + key ||
              (value.tool === 'verify_voice_clone' && ['voice_id', 'model_id', 'id'].includes(key)))
          ),
      )
      .map(([key, s]) =>
        modelField(key, s, {name: isUpload ? 'Upload' : 'Voice', voiceId: '', personality: '', options: args}),
      );
  return {
    tool: value.tool,
    tools: value.tools
      .filter(t => ['create_voice_clone', 'verify_voice_clone', 'design_voice', 'save_designed_voice'].includes(t.name))
      .map(t => ({
        id: t.name,
        label: (
          {
            create_voice_clone: 'Clone from a recording',
            verify_voice_clone: 'Verify the actual speaker',
            design_voice: 'Design a voice',
            save_designed_voice: 'Save a designed voice',
          } as any
        )[t.name],
      })),
    fields: fields(tool?.inputSchema, value.args, false),
    uploadFields: fields(upload?.inputSchema, value.uploadArgs, true),
    bindings,
    binding: bound,
    reference: value.reference,
    parent: value.parent,
    prompt: parent?.prompt ?? '',
    voiceId: parent?.voiceId ?? '',
    assets: value.assets.map(a => ({id: a.id, name: a.name, duration: a.duration, selected: a.id === value.selected})),
    selected: value.selected,
    items: value.items.map(i => ({
      id: i.id,
      tool: i.tool,
      status: i.status,
      error: i.error,
      voiceId: i.voiceId,
      verificationRequired: i.verificationRequired,
      verified: i.verified,
      prompt: i.prompt,
      reference: i.reference,
      references: i.references,
      receipt: i.receipt,
      settings: i.settings,
      result: i.result,
      consented: i.consented,
    })),
    pending: !!value.intent,
    available: !!tool,
  };
}
export function editVoiceField(value: State, group: string, key: string, text: string, reset: boolean) {
  const schema = value.tools.find(t => t.name === (group === 'Upload' ? 'get_upload_url' : value.tool))?.inputSchema
    ?.properties?.[key];
  if (!schema || ['__proto__', 'constructor', 'prototype'].includes(key))
    throw new Error('Refresh Fish’s actual controls before editing this field.');
  const args = {...(group === 'Upload' ? value.uploadArgs : value.args)};
  if (reset) delete args[key];
  else {
    let parsed: unknown = text;
    if (schema.type === 'number' || schema.type === 'integer') {
      parsed = Number(text);
      if (!text.trim() || !Number.isFinite(parsed) || (schema.type === 'integer' && !Number.isInteger(parsed)))
        throw new Error('Enter a valid number.');
    } else if (schema.enum || schema.type === 'boolean' || !['string', 'number', 'integer'].includes(schema.type))
      parsed = JSON.parse(text);
    args[key] = parsed;
  }
  if (JSON.stringify(args).length > 65536) throw new Error('Voice settings exceed their bound.');
  return {...value, ...(group === 'Upload' ? {uploadArgs: args} : {args})};
}
const assetIndex = z.array(asset.omit({peaks: true})).max(1000),
  assetIndexFile = 'app:/data/voice-assets.json';
export async function retainedVoiceAssets(storage: Storage) {
  try {
    return assetIndex.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(assetIndexFile))));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return [];
    throw e;
  }
}
export async function retainVoiceAsset(storage: Storage, service: string, value: unknown, name: string) {
  const parsed = asset.parse({
      ...z.object({id: z.unknown(), src: z.unknown(), duration: z.unknown(), peaks: z.unknown()}).parse(value),
      name: name.slice(0, 200),
    }),
    lock = await gate(storage, assetIndexFile + '.lock');
  try {
    const all = await retainedVoiceAssets(storage);
    if (all.length >= 1000) throw new Error('The retained reference library is full.');
    await stateFs(storage).atomicWriteFile(
      assetIndexFile,
      new TextEncoder().encode(
        JSON.stringify([...all.filter(a => a.id !== parsed.id), (({peaks, ...metadata}) => metadata)(parsed)]),
      ),
    );
    return changeVoiceWorkshop(storage, service, v => {
      if (v.assets.length >= 100)
        throw new Error('The voice reference library is full. Existing recordings are retained.');
      return {...v, assets: [...v.assets, parsed], selected: parsed.id, reference: ''};
    });
  } finally {
    await lock.unlock();
  }
}
export async function voiceAssets(storage: Storage) {
  return new Map((await retainedVoiceAssets(storage)).map(a => [a.src, a.duration]));
}
export async function voiceReferenceAsset(storage: Storage, service: string, id: string): Promise<Asset> {
  const a = (await readVoiceWorkshop(storage, service)).assets.find(a => a.id === id);
  if (!a) throw new Error('Choose a retained reference recording.');
  return {id: a.id, src: a.src, duration: a.duration, bins: peakBins(a.peaks, a.duration)};
}
async function reply(response: Response) {
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? 'The voice service could not complete this request.');
  return value;
}
export async function refreshVoiceWorkshop(storage: Storage, service: string, http: SyncHttp) {
  const [capabilities, list] = await Promise.all([
    reply(await http('/v1/fish/voice-capabilities')),
    reply(await http('/v1/fish/voice-operations')),
  ]);
  return changeVoiceWorkshop(storage, service, v => ({...v, tools: capabilities.tools, items: list.items}));
}
export async function sendVoiceIntent(
  storage: Storage,
  service: string,
  http: SyncHttp,
  path: string,
  payload: Record<string, unknown>,
  native?: NativeModule | null,
) {
  const saved = await changeVoiceWorkshop(storage, service, async v => {
      const nonce = v.intent
          ? ''
          : native?.available
            ? String((await native.later({op: 'newId'})).id)
            : crypto.randomUUID(),
        intent = v.intent ?? {key: syncValueHash([nonce, v.next, path, payload]), body: JSON.stringify(payload), path};
      if (intent.body !== JSON.stringify(payload) || intent.path !== path)
        throw new Error('Check the previous voice request before preparing different work.');
      return {...v, next: v.intent ? v.next : v.next + 1, intent};
    }),
    intent = saved.intent!;
  const response = await http(path, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({...JSON.parse(intent.body), requestKey: intent.key}),
  });
  if (response.status >= 400 && response.status < 500) {
    const error = await response.json();
    await changeVoiceWorkshop(storage, service, v => ({...v, intent: null}));
    throw new Error(error.error ?? 'The voice service rejected this draft.');
  }
  const result = operation.parse(await reply(response));
  return changeVoiceWorkshop(storage, service, v => ({
    ...v,
    intent: null,
    reference: result.reference || v.reference,
    items: [result, ...v.items.filter(i => i.id !== result.id)].slice(0, 100),
  }));
}
export async function uploadVoiceReference(
  storage: Storage,
  service: string,
  http: SyncHttp,
  native: NativeModule | undefined | null,
) {
  if (!native?.available) throw new Error('Use the native app to upload a recording.');
  const v = await readVoiceWorkshop(storage, service),
    a = v.assets.find(a => a.id === v.selected);
  if (!a) throw new Error('Choose a reference recording first.');
  const invoke = async (request: Record<string, unknown>) => {
      const result = await native.later(request);
      if (result.ok !== true)
        throw new Error(typeof result.error === 'string' ? result.error : 'The recording transfer failed.');
      return result;
    },
    hash = await invoke({op: 'syncHash', src: a.src});
  if (Number(hash.duration) > 120 || Number(hash.bytes) > 64 * 1024 * 1024)
    throw new Error('Voice references must be at most two minutes and 64 MiB.');
  const manifest = {hash: hash.hash, bytes: hash.bytes, duration: hash.duration, chunks: hash.chunks},
    upload = await reply(
      await http('/v1/sync/uploads', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(manifest),
      }),
    );
  if (!upload.ready) {
    const chunks = hash.chunks as string[];
    for (let i = 0; i < chunks.length; i++) {
      if (upload.present.includes(i)) continue;
      const part = await invoke({
        op: 'syncUploadPart',
        src: a.src,
        hash: hash.hash,
        bytes: hash.bytes,
        index: i,
        partHash: chunks[i],
      });
      try {
        await reply(
          await http(`/v1/sync/uploads/${hash.hash}/${upload.generation}/parts/${i}`, {
            method: 'PUT',
            headers: {'Content-Type': 'application/octet-stream', 'X-Part-SHA256': chunks[i]},
            exactBodyFrom: String(part.path),
            exactTimeout: 180000,
          }),
        );
      } finally {
        await storage.fs.rm(String(part.path)).catch(() => {});
      }
    }
    await reply(await http(`/v1/sync/uploads/${hash.hash}/${upload.generation}/finish`, {method: 'POST'}));
  }
  return sendVoiceIntent(
    storage,
    service,
    http,
    '/v1/fish/voice-references',
    {hash: hash.hash, label: a.name, args: v.uploadArgs},
    native,
  );
}
export async function proposeVoice(storage: Storage, service: string, http: SyncHttp, native?: NativeModule | null) {
  const v = await readVoiceWorkshop(storage, service),
    view = voiceWorkshopView(v),
    args = {...v.args},
    parent = v.items.find(i => i.id === v.parent),
    tool = v.tools.find(t => t.name === v.tool);
  if (v.tool === 'verify_voice_clone') {
    const key = ['voice_id', 'model_id', 'id'].find(k => tool?.inputSchema?.properties?.[k]);
    if (!key || !parent?.voiceId) throw new Error('Choose a verification-required receipt first.');
    args[key] = parent.voiceId;
  }
  return sendVoiceIntent(
    storage,
    service,
    http,
    '/v1/fish/voice-operations',
    {
      tool: v.tool,
      args,
      bindings: view.binding ? [{pointer: view.binding, reference: v.reference}] : [],
      ...(v.parent ? {parent: v.parent} : {}),
    },
    native,
  );
}
