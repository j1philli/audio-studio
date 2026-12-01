/** Local overrides apply to the next take of this passage, never to the show cast. */
import {z} from 'zod';
import {syncValueHash} from './sync-client';
import type {Storage} from './app.contract.d.ts';
import {readModelSchema, modelFields, setModelControl} from './model-controls';
import {gate} from './gates';
import {stateFs} from './state-files';
const controls = z
    .record(z.unknown())
    .refine(v => JSON.stringify(v).length <= 8192, 'Passage controls exceed their size limit.'),
  file = (source: string, id: string) => 'app:/data/passage-controls-' + syncValueHash([source, id]) + '.json';
export async function readPassageControls(storage: Storage, source: string, id: string) {
  try {
    return controls.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(file(source, id)))));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return {};
    throw e;
  }
}
export async function changePassageControls(
  storage: Storage,
  source: string,
  id: string,
  key: string,
  value: string,
  reset: boolean,
) {
  const lock = await gate(storage, file(source, id) + '.lock');
  try {
    const options = setModelControl(
      await readModelSchema(storage),
      {name: 'Passage', voiceId: '', personality: '', options: await readPassageControls(storage, source, id)},
      key,
      value,
      reset,
    );
    await stateFs(storage).atomicWriteFile(
      file(source, id),
      new TextEncoder().encode(JSON.stringify(controls.parse(options))),
    );
  } finally {
    await lock.unlock();
  }
}
export async function passageControlView(storage: Storage, source: string, id: string) {
  const value = modelFields(await readModelSchema(storage), [
    {name: 'Passage', voiceId: '', personality: '', options: await readPassageControls(storage, source, id)},
  ]);
  return {message: value.message, fields: value.groups[0]?.fields ?? []};
}
