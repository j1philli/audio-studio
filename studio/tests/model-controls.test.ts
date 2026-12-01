import {test, expect} from 'bun:test';
import {modelFields, setModelControl, saveModelSchema, readModelSchema} from '../model-controls';
import {speechArguments} from '../script';
import Ajv from 'ajv';
const schema = {
  id: 'live-schema',
  properties: {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    instructions: {type: 'string'},
    temperature: {type: 'number', minimum: 0, maximum: 1, default: 0.7},
    format: {type: 'string', enum: ['wav', 'mp3'], default: 'wav'},
    normalize: {type: 'boolean', default: true},
    references: {type: 'array', items: {type: 'string'}},
  },
};
test('native controls expose actual provider fields, keep overrides per speaker and validate values before changing the cast', () => {
  const maya = {name: 'Maya', voiceId: 'voice', personality: 'Warm'},
    eli = {name: 'Eli', provider: 'xai' as const, voiceId: 'eve', personality: 'Curious'};
  const fields = modelFields(schema, [maya, eli]);
  expect(fields.groups).toHaveLength(1);
  expect(fields.groups[0].fields.map(f => f.key)).toEqual(['temperature', 'format', 'normalize', 'references']);
  let options = setModelControl(schema, maya, 'temperature', '.4', false);
  options = setModelControl(schema, {...maya, options}, 'normalize', 'false', false);
  options = setModelControl(schema, {...maya, options}, 'format', '"mp3"', false);
  options = setModelControl(schema, {...maya, options}, 'references', '["one"]', false);
  const args = speechArguments(
    'Supplied words.',
    {...maya, options},
    {type: 'object', required: ['text', 'voice_id'], properties: schema.properties, additionalProperties: false},
  );
  expect(args.temperature).toBe(0.4);
  expect(args.normalize).toBe(false);
  expect(args.instructions).toBe('Warm');
  expect(new Ajv({strict: false}).compile({type: 'object', properties: schema.properties})(args)).toBe(true);
  expect(() => setModelControl(schema, maya, 'temperature', '2', false)).toThrow('between');
  expect(() => setModelControl(schema, maya, 'format', '"fake-model-option"', false)).toThrow('exposed');
  expect(() => setModelControl(schema, eli, 'temperature', '.4', false)).toThrow('not exposed');
  expect(setModelControl(schema, {...maya, options}, 'temperature', '', true).temperature).toBeUndefined();
  expect(options.temperature).toBe(0.4);
});
test('only an explicit successful capability refresh replaces the offline model schema', async () => {
  const files = new Map<string, Uint8Array>(),
    storage = {
      fs: {
        readFile: async (path: string) => {
          const value = files.get(path);
          if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return value.buffer as ArrayBuffer;
        },
        atomicWriteFile: async (path: string, body: Uint8Array) => {
          files.set(path, body);
        },
        flock: async () => ({unlock: async () => {}}),
      },
    };
  expect(await readModelSchema(storage)).toBeNull();
  await saveModelSchema(storage, {
    operations: [{name: 'text_to_speech', inputSchema: {properties: schema.properties}}],
  });
  const original = await readModelSchema(storage);
  expect(original?.properties.temperature.maximum).toBe(1);
  await expect(saveModelSchema(storage, {error: 'Connect Fish first.'})).rejects.toThrow('Connect Fish');
  expect((await readModelSchema(storage))?.id).toBe(original!.id);
});
test('the Fish model has its own cast picker, so advanced controls do not list it', () => {
  const live = {...schema, properties: {...schema.properties, model: {type: 'string', enum: ['s2.1-pro', 'drama-3']}}};
  const keys = modelFields(live, [{name: 'Maya', voiceId: 'voice', personality: ''}]).groups[0].fields.map(f => f.key);
  expect(keys).not.toContain('model');
});
