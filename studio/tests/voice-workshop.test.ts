import {test, expect} from 'bun:test';
import {
  readVoiceWorkshop,
  changeVoiceWorkshop,
  voiceWorkshopView,
  editVoiceField,
  sendVoiceIntent,
} from '../voice-workshop';
import type {Storage} from '../app.contract.d.ts';
test('voice network intents survive lost replies, retry the same key and clear definite rejections', async () => {
  const files = new Map<string, Uint8Array>(),
    storage = {
      fs: {
        readFile: async (p: string) => {
          if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return files.get(p)!.slice().buffer;
        },
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b);
        },
        flock: async () => ({unlock: async () => {}}),
      },
    } as unknown as Storage,
    service = 'https://voice.example';
  let first = true,
    keys: string[] = [];
  const http = async (_p: string, init: any) => {
    const body = JSON.parse(init.body);
    keys.push(body.requestKey);
    if (first) {
      first = false;
      throw new Error('Reply lost');
    }
    return Response.json({
      id: crypto.randomUUID(),
      kind: 'voice',
      tool: 'design_voice',
      status: 'draft',
      error: '',
      voiceId: '',
      verificationRequired: false,
      verified: false,
      prompt: '',
      reference: '',
      receipt: '',
      result: '',
      consented: false,
    });
  };
  await expect(
    sendVoiceIntent(storage, service, http, '/v1/fish/voice-operations', {
      tool: 'design_voice',
      args: {description: 'Warm'},
    }),
  ).rejects.toThrow('Reply lost');
  expect((await readVoiceWorkshop(storage, service)).intent).not.toBeNull();
  await expect(
    sendVoiceIntent(storage, service, http, '/v1/fish/voice-operations', {
      tool: 'design_voice',
      args: {description: 'Different'},
    }),
  ).rejects.toThrow('previous');
  await sendVoiceIntent(storage, service, http, '/v1/fish/voice-operations', {
    tool: 'design_voice',
    args: {description: 'Warm'},
  });
  expect(keys[0]).toBe(keys[1]);
  expect((await readVoiceWorkshop(storage, service)).intent).toBeNull();
  await expect(
    sendVoiceIntent(
      storage,
      service,
      async () => Response.json({error: 'Invalid field'}, {status: 400}),
      '/v1/fish/voice-operations',
      {tool: 'design_voice', args: {}},
    ),
  ).rejects.toThrow('Invalid field');
  expect((await readVoiceWorkshop(storage, service)).intent).toBeNull();
});
test('voice forms use the exposed schema, bind only real reference inputs and keep settings separate', async () => {
  const missing = () => {
      throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
    },
    files = new Map<string, Uint8Array>(),
    storage = {
      fs: {
        readFile: async (p: string) => files.get(p)?.slice().buffer ?? missing(),
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b);
        },
        flock: async () => ({unlock: async () => {}}),
      },
    } as unknown as Storage;
  let value = await changeVoiceWorkshop(storage, 'service', v => ({
    ...v,
    tools: [
      {
        name: 'create_voice_clone',
        inputSchema: {
          properties: {
            name: {type: 'string', title: 'Voice name'},
            samples: {type: 'array', items: {type: 'string', description: 'Reference audio URL'}},
            mode: {type: 'string', enum: ['warm', 'bright']},
          },
        },
      },
      {name: 'get_upload_url', inputSchema: {properties: {filename: {type: 'string'}}}},
    ],
  }));
  expect(voiceWorkshopView(value).bindings).toEqual([{id: '/samples/0', label: 'samples · 0'}]);
  value = editVoiceField(value, 'Voice', 'name', 'Maya', false);
  value = editVoiceField(value, 'Upload', 'filename', 'maya.wav', false);
  expect(value.args).toEqual({name: 'Maya'});
  expect(value.uploadArgs).toEqual({filename: 'maya.wav'});
  expect(() => editVoiceField(value, 'Voice', 'fake_emotion', 'excited', false)).toThrow('actual controls');
  expect(voiceWorkshopView(value).fields.find(f => f.key === 'name')?.value).toBe('Maya');
});
