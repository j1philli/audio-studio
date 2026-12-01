/** Native forms for the connected Fish model's actual controls. No provider calls here. */
import type {MailStorage} from './proposal-mailbox';
import type {CastMember} from './script';
import {stateFs} from './state-files';
export type ModelField = {
  key: string;
  label: string;
  description: string;
  kind: string;
  value: string;
  configured: boolean;
  fallback: string;
  choices: {id: string; label: string}[];
  minimum: number;
  maximum: number;
};
export type ModelSchema = {id: string; properties: Record<string, any>};
const file = 'app:/data/fish-model-controls.json';
export async function readModelSchema(storage: MailStorage): Promise<ModelSchema | null> {
  try {
    const value = JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(file)));
    if (
      typeof value.id !== 'string' ||
      !value.properties ||
      typeof value.properties !== 'object' ||
      Array.isArray(value.properties)
    )
      throw new Error('The saved model schema is invalid. Refresh its controls.');
    return value;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
export async function saveModelSchema(storage: MailStorage, value: any) {
  const tool = value?.operations?.find((tool: any) => tool.name === 'text_to_speech');
  if (!tool?.inputSchema?.properties)
    throw new Error(value?.error || 'The connected Fish service exposes no speech control schema.');
  const schema = {id: crypto.randomUUID(), properties: tool.inputSchema.properties};
  if (JSON.stringify(schema).length > 1024 * 1024) throw new Error('The model schema exceeds its size limit.');
  await stateFs(storage).atomicWriteFile(file, new TextEncoder().encode(JSON.stringify(schema)));
}
export function modelField(key: string, schema: any, member: CastMember): ModelField {
  const configured = Object.hasOwn(member.options || {}, key),
    value = configured ? member.options![key] : undefined;
  const kind = Array.isArray(schema.enum)
    ? 'enum'
    : schema.type === 'boolean'
      ? 'boolean'
      : schema.type === 'integer' || schema.type === 'number'
        ? 'number'
        : schema.type === 'string'
          ? 'string'
          : 'json';
  const encode = (value: unknown) =>
    value === undefined
      ? ''
      : kind === 'enum' || kind === 'boolean' || kind === 'json'
        ? JSON.stringify(value)
        : String(value);
  const choices = kind === 'enum' ? schema.enum : kind === 'boolean' ? [true, false] : [];
  return {
    key,
    label: typeof schema.title === 'string' ? schema.title.slice(0, 160) : key.replaceAll('_', ' '),
    description: typeof schema.description === 'string' ? schema.description.slice(0, 1000) : '',
    kind,
    value: encode(value),
    configured,
    fallback: schema.default === undefined ? 'Model default' : `Model default: ${encode(schema.default).slice(0, 160)}`,
    choices: choices.map((v: unknown) => ({id: JSON.stringify(v), label: String(v).slice(0, 160)})),
    minimum: Number.isFinite(schema.minimum) ? schema.minimum : -1e12,
    maximum: Number.isFinite(schema.maximum) ? schema.maximum : 1e12,
  };
}
export function modelFields(schema: ModelSchema | null, cast: CastMember[]) {
  return {
    schemaId: schema?.id ?? '',
    message: schema
      ? 'Controls come from the last explicit Fish schema refresh. Generation validates them against the current live model.'
      : 'Refresh the connected Fish model to edit its available controls. Saved overrides remain available offline.',
    groups: schema
      ? cast
          .filter(c => (c.provider ?? 'fish') === 'fish')
          .map(member => ({
            speaker: member.name,
            fields: Object.entries(schema.properties)
              .filter(
                ([key]) =>
                  ![
                    'text',
                    'voice',
                    'voice_id',
                    'reference_id',
                    'instructions',
                    // The model is a first-class cast field with its own picker.
                    'model',
                    '__proto__',
                    'constructor',
                    'prototype',
                  ].includes(key),
              )
              .map(([key, value]) => modelField(key, value, member)),
          }))
      : [],
  };
}
export function setModelControl(
  schema: ModelSchema | null,
  member: CastMember,
  key: string,
  text: string,
  reset: boolean,
): Record<string, unknown> {
  const found = modelFields(schema, [member]).groups[0]?.fields.find(f => f.key === key);
  if (!found) throw new Error('This control is not exposed by the saved model schema. Refresh it before editing.');
  const options = {...member.options};
  if (reset) {
    delete options[key];
    return options;
  }
  let value: unknown = text;
  if (found.kind === 'number') {
    if (!text.trim() || !Number.isFinite(Number(text)))
      throw new Error('Enter a valid number or use the model default.');
    value = Number(text);
    if ((value as number) < found.minimum || (value as number) > found.maximum)
      throw new Error(`Use a value between ${found.minimum} and ${found.maximum}.`);
    if (schema!.properties[key].type === 'integer' && !Number.isInteger(value))
      throw new Error('This model control needs a whole number.');
  }
  if (['enum', 'boolean', 'json'].includes(found.kind)) value = JSON.parse(text);
  if (found.choices.length && !found.choices.some(c => c.id === JSON.stringify(value)))
    throw new Error('Choose a value exposed by the model.');
  options[key] = value;
  if (JSON.stringify(options).length > 8192) throw new Error('The saved model controls are too large.');
  return options;
}
