/** Native voice creation and verification with a mocked provider. No actual identity claim. */
import {resolve, join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
const root = resolve(import.meta.dir, '..'),
  host = process.argv[2],
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const dir = await mkdtemp(join(tmpdir(), 'native-voice-')),
  label = 'n9-voice-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', label);
let uploads = 0;
const calls: string[] = [],
  schema = (properties: any, required: string[]) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  });
const fish = {
  tools: async () => [
    {
      name: 'get_upload_url',
      inputSchema: schema({filename: {type: 'string', title: 'Recording filename'}}, ['filename']),
    },
    {
      name: 'create_voice_clone',
      inputSchema: schema(
        {audio_url: {type: 'string', description: 'Reference audio URL'}, name: {type: 'string', title: 'Voice name'}},
        ['audio_url', 'name'],
      ),
    },
    {
      name: 'verify_voice_clone',
      inputSchema: schema(
        {voice_id: {type: 'string'}, audio_url: {type: 'string', description: 'Actual speaker reference audio URL'}},
        ['voice_id', 'audio_url'],
      ),
    },
    {name: 'design_voice', inputSchema: schema({description: {type: 'string'}}, ['description'])},
  ],
  call: async (name: string, args: any) => {
    calls.push(name);
    if (name === 'get_upload_url')
      return {
        structuredContent: {
          upload_url: 'https://uploads.example/slot?signature=private',
          file_url: 'https://files.example/' + args.filename,
        },
      };
    if (name === 'create_voice_clone')
      return {
        structuredContent: {
          voice_id: 'mock-maya-voice',
          verification_required: true,
          verification_prompt: 'Welcome to the Maya and Eli audio workshop.',
        },
      };
    if (name === 'verify_voice_clone')
      return {structuredContent: {voice_id: 'mock-maya-voice', verified: true, verification_required: false}};
    throw new Error('This fixture does not synthesize audio.');
  },
} as any;
const app = createService({
    dir,
    token: 'native-voice-only',
    fish,
    voiceUpload: async () => {
      uploads++;
    },
  }),
  server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
app.startBackground();
const base = [
  join(root, 'tools/native.sh'),
  'agent',
  host,
  '--json',
  '--chrome',
  'platform',
  ...(host === 'ios' ? ['--sim', sim] : []),
  '--storage',
  label,
];
async function drive(ops: string[], suffix: string) {
  const prefix = [
      ...(host === 'macos' ? ['resize 1100 780'] : []),
      ...(suffix === '.upload'
        ? []
        : [
            'clock data',
            'clock settle',
            'tap library-settings',
            'clock data',
            'clock settle',
            'tap voice-workshop',
            'clock data',
            'clock settle',
          ]),
    ],
    p = Bun.spawn([...base, '--url', '/shows', ...prefix, ...ops], {
      cwd: root,
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    }),
    [exit, text, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Voice native drive failed ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(s => JSON.parse(s))
    .slice(prefix.length);
}
const check = (v: unknown, e: unknown, label: string) => {
  if (JSON.stringify(v) !== JSON.stringify(e)) throw new Error(label + ': ' + JSON.stringify(v));
};
const settle = ['clock data', 'clock settle'];
async function approve(id: string, actual: boolean, suffix: string) {
  await drive(
    [
      ...settle,
      'tap voice-refresh',
      ...settle,
      `type voice-speaker-${id} "Mock speaker — not a human identity"`,
      `type voice-speaker-${id} key Enter`,
      'tap voice-rights-' + id,
      ...(actual ? ['tap voice-actual-speaker-' + id] : []),
      'tap voice-approve-' + id,
      ...settle,
    ],
    suffix,
  );
}
try {
  await drive(
    [
      ...settle,
      'tap library-settings',
      ...settle,
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "native-voice-only"',
      'type token key Enter',
      'tap voice-workshop',
      ...settle,
      'tap voice-refresh',
      ...settle,
      'tap voice-pick-reference',
      'pick voice-reference-picker ".exact/picks/trial.wav"',
      ...settle,
      'state voiceError',
      'type model-Upload-filename "maya.wav"',
      'type model-Upload-filename key Enter',
      ...settle,
      'tap voice-upload',
      ...settle,
    ],
    '.upload',
  );
  let upload = app.voices.list().items.find(i => i.tool === 'get_upload_url')!;
  check(upload?.status, 'draft', 'Upload approval required');
  check(uploads, 0, 'No upload before consent');
  await approve(upload.id, false, '.upload-consent');
  await app.voices.tick(() => app.provider.worker.capture());
  check(app.voices.view(upload.id).status, 'completed', 'Uploaded reference');
  check(uploads, 1, 'One immutable upload');
  await drive(
    [
      ...settle,
      'tap voice-refresh',
      ...settle,
      'tap voice-use-' + upload.id,
      ...settle,
      'type model-Voice-name "Maya · recurring cast"',
      'type model-Voice-name key Enter',
      ...settle,
      'tap voice-prepare',
      ...settle,
      'state voiceError',
    ],
    '.draft',
  );
  let clone = app.voices.list().items.find(i => i.tool === 'create_voice_clone')!;
  check(clone?.status, 'draft', 'Owner approval required');
  check(calls.filter(c => c === 'create_voice_clone').length, 0, 'No pre-approval clone');
  await approve(clone.id, false, '.approve');
  await app.voices.tick(() => app.provider.worker.capture());
  clone = app.voices.view(clone.id);
  check(clone.verificationRequired, true, 'Provider prompt required');
  await Bun.write(
    join(root, 'studio/.exact/picks/verification.wav'),
    Bun.file(join(root, 'studio/assets/maya-alternate.wav')),
  );
  await drive(
    [
      ...settle,
      'tap voice-refresh',
      ...settle,
      'tap voice-verify-' + clone.id,
      ...settle,
      'state voiceWorkshop.prompt',
      'tap voice-pick-reference',
      'pick voice-reference-picker ".exact/picks/verification.wav"',
      ...settle,
      'type model-Upload-filename "verification.wav"',
      'type model-Upload-filename key Enter',
      ...settle,
      'tap voice-upload',
      ...settle,
    ],
    '.verification-recording',
  );
  let promptUpload = app.voices.list().items.find(i => i.tool === 'get_upload_url' && i.id !== upload.id)!;
  check(promptUpload.status, 'draft', 'Post-prompt recording approval');
  await approve(promptUpload.id, false, '.prompt-consent');
  await app.voices.tick(() => app.provider.worker.capture());
  check(app.voices.view(promptUpload.id).status, 'completed', 'Distinct post-prompt recording uploaded');
  await drive(
    [
      ...settle,
      'tap voice-refresh',
      ...settle,
      'tap voice-use-' + promptUpload.id,
      ...settle,
      'tap voice-prepare',
      ...settle,
      'state voiceError',
    ],
    '.verification',
  );
  let verification = app.voices.list().items.find(i => i.tool === 'verify_voice_clone')!;
  check(verification?.status, 'draft', 'Verification prepared');
  check(calls.filter(c => c === 'verify_voice_clone').length, 0, 'No verification before attestation');
  await approve(verification.id, true, '.attest');
  await app.voices.tick(() => app.provider.worker.capture());
  check(app.voices.view(verification.id).verified, true, 'Mocked provider decision');
  const current = await drive(
    [
      ...settle,
      'tap voice-refresh',
      ...settle,
      'state voiceError',
      'state project.revision',
      'state hatches',
      'clock +1000',
      ...settle,
      'screenshot ' +
        join(root, 'docs/ui-audit/evidence/navigation-n9-voice-' + host + '.png') +
        (host === 'macos' ? ' window' : ''),
    ],
    '.receipt',
  );
  check(current[settle.length + 1 + settle.length], '', 'Native operation error');
  check(current[settle.length + 2 + settle.length], 0, 'Episode unchanged');
  server.stop(true);
  const offline = await drive(
    [...settle, 'state voiceWorkshop.items.0.verified', 'state voiceWorkshop.items.0.voiceId'],
    '.offline',
  );
  check(offline.at(-2), true, 'Offline receipt');
  check(offline.at(-1), 'mock-maya-voice', 'Retained voice identity');
  check(calls.filter(c => c === 'create_voice_clone').length, 1, 'No clone replay');
  check(calls.filter(c => c === 'verify_voice_clone').length, 1, 'No verification replay');
  check(uploads, 2, 'Two separately approved references');
  check(app.store.used(), 0, 'No Fish credit spend');
  console.log(
    JSON.stringify({
      host,
      storage: label,
      uploads,
      calls,
      paidProviderCalls: 0,
      identityVerification: 'mocked only',
      offline: true,
    }),
  );
} finally {
  await app.stopBackground();
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
