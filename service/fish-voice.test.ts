import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store';
import {AudioStore} from './sync-audio';
import {runMedia} from './media';
import {FishVoices} from './fish-voice';
test('Fish reference uploads and each voice operation require fresh owner consent; verification uses new post-prompt audio and uncertain mutations never replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fish-voices-')),
    store = new Store(dir),
    calls: string[] = [],
    uploaded: string[] = [];
  let lose = false,
    changed = false;
  const schema = (properties: any, required: string[]) => ({
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    }),
    fish = {
      tools: async () => [
        {name: 'get_upload_url', inputSchema: schema({filename: {type: 'string'}}, ['filename'])},
        {
          name: 'create_voice_clone',
          inputSchema: schema(
            {audio_url: {type: 'string'}, name: {type: 'string'}, ...(changed ? {new_control: {type: 'string'}} : {})},
            changed ? ['audio_url', 'name', 'new_control'] : ['audio_url', 'name'],
          ),
        },
        {
          name: 'verify_voice_clone',
          inputSchema: schema({voice_id: {type: 'string'}, audio_url: {type: 'string'}}, ['voice_id', 'audio_url']),
        },
        {name: 'design_voice', inputSchema: schema({description: {type: 'string'}}, ['description'])},
      ],
      call: async (name: string, args: any) => {
        calls.push(name);
        if (name === 'get_upload_url')
          return {
            structuredContent: {
              upload_url: 'https://uploads.example/' + args.filename + '?signature=private',
              file_url: 'https://files.example/' + args.filename,
            },
          };
        if (name === 'create_voice_clone')
          return {
            structuredContent: {
              voice_id: 'fixture-voice',
              verification_required: true,
              verification_prompt: 'Read this exact sentence.',
            },
          };
        if (name === 'verify_voice_clone') {
          expect(args.audio_url).toBe('https://files.example/verification.wav');
          return {structuredContent: {voice_id: 'fixture-voice', verified: true, verification_required: false}};
        }
        if (lose) throw new Error('A complete reply was lost');
        return {structuredContent: {voice_id: 'designed-fixture', verification_required: false}};
      },
    } as any;
  try {
    const audio = new AudioStore(store.db, join(dir, 'audio'), async path =>
        JSON.parse(await runMedia(['python3', 'tools/audio_metadata.py', path])),
      ),
      add = async (name: string) => {
        const copy = join(dir, name);
        await Bun.write(copy, Bun.file('studio/assets/' + name));
        const metadata = JSON.parse(await runMedia(['python3', 'tools/audio_metadata.py', copy]));
        return audio.registerFile(copy, metadata.duration);
      },
      blob = await add('trial.wav'),
      voices = new FishVoices(store, fish, audio, async (_url, path, hash) => {
        expect(path).toBe(audio.path(hash));
        uploaded.push(hash);
      }),
      capture = () => ((run: () => unknown) => run()) as any;
    const reference = await voices.prepareReference({
      hash: blob.hash,
      label: 'Clone source',
      args: {filename: 'speaker.wav'},
      requestKey: 'reference',
    });
    expect(reference.status).toBe('draft');
    await voices.tick(capture);
    expect(calls).toHaveLength(0);
    voices.approve(reference.id, {speaker: 'Fixture speaker', rights: true});
    await voices.tick(capture);
    expect(voices.view(reference.id).status).toBe('completed');
    expect(uploaded).toEqual([blob.hash]);
    expect(voices.view(reference.id).result).not.toContain('signature=private');
    const request = {
        tool: 'create_voice_clone',
        args: {name: 'Consented fixture voice'},
        bindings: [{pointer: '/audio_url', reference: reference.id}],
        requestKey: 'clone-once',
      },
      clone = await voices.propose(request);
    await voices.tick(capture);
    expect(calls).toEqual(['get_upload_url']);
    voices.approve(clone.id, {speaker: 'Fixture speaker', rights: true});
    await voices.tick(capture);
    const parent = voices.view(clone.id);
    expect(parent.prompt).toBe('Read this exact sentence.');
    expect(parent.verificationRequired).toBe(true);
    expect(parent.references[0].hash).toBe(blob.hash);
    expect((await voices.propose(request)).id).toBe(clone.id);
    const verify = {
      tool: 'verify_voice_clone',
      args: {voice_id: 'fixture-voice'},
      bindings: [{pointer: '/audio_url', reference: reference.id}],
      parent: clone.id,
      requestKey: 'verification',
    };
    await expect(voices.propose(verify)).rejects.toThrow('different recording');
    const verificationBlob = await add('maya-alternate.wav'),
      verificationUpload = await voices.prepareReference({
        hash: verificationBlob.hash,
        label: 'Post-prompt speaker recording',
        args: {filename: 'verification.wav'},
        requestKey: 'verification-upload',
      });
    voices.approve(verificationUpload.id, {speaker: 'Fixture speaker', rights: true});
    await voices.tick(capture);
    const verification = await voices.propose({
      ...verify,
      bindings: [{pointer: '/audio_url', reference: verificationUpload.id}],
    });
    expect(verification.prompt).toBe(parent.prompt);
    expect(() =>
      voices.approve(verification.id, {
        speaker: 'Fixture speaker',
        rights: true,
        actualSpeaker: false,
        prompt: parent.prompt,
      }),
    ).toThrow('actual speaker');
    expect(() =>
      voices.approve(verification.id, {
        speaker: 'Fixture speaker',
        rights: true,
        actualSpeaker: true,
        prompt: 'Substitute sentence.',
      }),
    ).toThrow('exact returned');
    voices.approve(verification.id, {
      speaker: 'Fixture speaker',
      rights: true,
      actualSpeaker: true,
      prompt: parent.prompt,
    });
    await voices.tick(capture);
    expect(voices.view(verification.id).verified).toBe(true);
    expect(voices.view(verification.id).voiceId).toBe('fixture-voice');
    const designed = await voices.propose({
      tool: 'design_voice',
      args: {description: 'Synthetic voice'},
      requestKey: 'design-unverified',
    });
    voices.approve(designed.id, {speaker: 'Synthetic fixture', rights: true});
    await voices.tick(capture);
    expect(voices.view(designed.id).verified).toBe(false);
    lose = true;
    const uncertain = await voices.propose({
      tool: 'design_voice',
      args: {description: 'Uncertain fixture'},
      requestKey: 'design-once',
    });
    voices.approve(uncertain.id, {speaker: 'Synthetic fixture', rights: true});
    await voices.tick(capture);
    await voices.tick(capture);
    expect(voices.view(uncertain.id).status).toBe('needs_review');
    expect(calls.filter(v => v === 'design_voice')).toHaveLength(2);
    expect(
      (
        await voices.propose({
          tool: 'design_voice',
          args: {description: 'Uncertain fixture'},
          requestKey: 'design-once',
        })
      ).id,
    ).toBe(uncertain.id);
    const cancelled = await voices.prepareReference({
      hash: blob.hash,
      args: {filename: 'cancelled.wav'},
      requestKey: 'cancelled-upload',
    });
    voices.cancel(cancelled.id);
    voices.cancel(cancelled.id);
    await voices.tick(capture);
    expect(voices.view(cancelled.id).status).toBe('cancelled');
    expect(calls.filter(v => v === 'get_upload_url')).toHaveLength(2);
    const stale = await voices.propose({...request, requestKey: 'schema-changed'});
    voices.approve(stale.id, {speaker: 'Fixture speaker', rights: true});
    changed = true;
    await voices.tick(capture);
    expect(voices.view(stale.id).status).toBe('rejected');
    expect(calls.filter(v => v === 'create_voice_clone')).toHaveLength(1);
    expect(store.used()).toBe(0);
    await voices.close();
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 20000);
