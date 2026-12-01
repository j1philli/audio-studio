/** Capability-led voice work. Side-effect intent precedes dispatch; verification requires owner evidence. */
import {z} from 'zod';
import {compiledValidator} from './schema-cache';
import {log} from './log';
import {Store} from './store';
import {Fish, unpack} from './fish';
import {AudioStore} from './sync-audio';
import {stableJSON} from '../studio/stable-json';
import {syncValueHash} from '../studio/sync-client';
import {publicLink} from '../studio/creative-resources';
import {uploadPublicAudio} from './public-upload';
import {writeFile} from 'node:fs/promises';
import {executeClaimed, type Fence} from './providers/execution';
import {join} from 'node:path';
const tools = ['create_voice_clone', 'verify_voice_clone', 'design_voice', 'save_designed_voice'] as const,
  voiceTool = z.enum(tools),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  uuid = z.string().uuid(),
  binding = z.object({pointer: z.string().min(1).max(300), reference: uuid}).strict();
const draft = z
  .object({
    tool: voiceTool,
    requestKey: z.string().min(1).max(128),
    args: z.record(z.unknown()),
    bindings: z.array(binding).max(10).default([]),
    parent: uuid.optional(),
  })
  .strict();
type Row = {
  id: string;
  kind: string;
  tool: string;
  key: string;
  payload: string;
  schema: string;
  status: string;
  receipt: string | null;
  result: string | null;
  consent: string | null;
  error: string;
  created: number;
};
type VoiceOutcome =
  | {kind: 'completed'; receipt: unknown; result: unknown}
  | {kind: 'rejected'; reason: string}
  | {kind: 'uncertain'; reason: string; receipt: unknown};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
function pointer(object: any, path: string, value: unknown) {
  if (!path.startsWith('/')) throw new Error('Use a JSON pointer from the actual Fish schema.');
  const keys = path
    .slice(1)
    .split('/')
    .map(k => k.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (keys.length > 8 || keys.some(k => !k || ['__proto__', 'constructor', 'prototype'].includes(k)))
    throw new Error('Invalid voice reference binding.');
  let at = object;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (at[key] === undefined) at[key] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    if (!at[key] || typeof at[key] !== 'object') throw new Error('The reference binding points through a non-object.');
    at = at[key];
  }
  const last = keys.at(-1)!;
  if (Array.isArray(at) && (!/^\d+$/.test(last) || Number(last) > at.length))
    throw new Error('The reference array binding has a gap.');
  at[last] = value;
}
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.values(value).flatMap(strings);
}
function resultInfo(value: any) {
  const body = value?.data && typeof value.data === 'object' ? value.data : value,
    required = body?.verification_required === true,
    prompt = required
      ? (['verification_prompt', 'prompt_sentence', 'verification_text', 'sentence', 'prompt']
          .map(k => body?.[k])
          .find(v => typeof v === 'string' && v.trim() && v.length <= 2000) ?? '')
      : '',
    id = ['voice_id', 'model_id', 'id'].map(k => body?.[k]).find(v => typeof v === 'string' && v.length <= 256) ?? '';
  return {
    voiceId: id,
    verificationRequired: required,
    verified:
      body?.verified === false || ['failed', 'rejected', 'unverified'].includes(body?.verification_status) || required
        ? false
        : body?.verified === true || body?.verification_status === 'verified',
    prompt,
  };
}
function redact(value: any): any {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object')
    return typeof value === 'string' && value.startsWith('https:')
      ? (() => {
          try {
            const u = new URL(value);
            u.search = '';
            u.hash = '';
            return u.href;
          } catch {
            return '[invalid provider link]';
          }
        })()
      : value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      /upload_url|token|authorization|secret/i.test(k) ? '[private upload slot]' : redact(v),
    ]),
  );
}
export class FishVoices {
  private active: Promise<void> | null = null;
  constructor(
    readonly store: Store,
    readonly fish: Fish,
    readonly audio: AudioStore,
    readonly upload: (url: string, path: string, hash: string) => Promise<void> = uploadPublicAudio,
  ) {
    store.db.exec(
      `CREATE TABLE IF NOT EXISTS fish_voice_tasks(id TEXT PRIMARY KEY,kind TEXT NOT NULL,tool TEXT NOT NULL,key TEXT UNIQUE NOT NULL,payload TEXT NOT NULL,schema TEXT NOT NULL,status TEXT NOT NULL,receipt TEXT,result TEXT,consent TEXT,error TEXT NOT NULL,created INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS fish_voice_references(id TEXT PRIMARY KEY,hash TEXT NOT NULL,url TEXT NOT NULL,duration REAL NOT NULL);CREATE TABLE IF NOT EXISTS fish_voice_slots(url TEXT PRIMARY KEY,hash TEXT NOT NULL);CREATE TABLE IF NOT EXISTS fish_voice_completions(sequence INTEGER PRIMARY KEY AUTOINCREMENT,operation TEXT UNIQUE NOT NULL);`,
    );
  }
  async capabilities() {
    const available = await this.fish.tools();
    return {
      tools: available
        .filter(t => [...tools, 'get_upload_url', 'get_voice'].includes(t.name as any))
        .map(t => ({...t, signature: syncValueHash([t.name, t.description ?? '', t.inputSchema])})),
      note: 'Voice creation and verification follow the connected Fish tools. Design availability and daily limits depend on the Fish plan. Speech synthesis remains a separate credit-consuming operation.',
    };
  }
  private row(id: string) {
    const row = this.store.db.query('SELECT * FROM fish_voice_tasks WHERE id=?').get(uuid.parse(id)) as Row | null;
    if (!row) throw new Error('Voice operation not found.');
    return row;
  }
  private async schema(name: string, args: unknown) {
    const tool = (await this.fish.tools()).find(t => t.name === name);
    if (!tool) throw new Error('The connected Fish account does not expose ' + name + '.');
    if (JSON.stringify(tool.inputSchema).length > 512 * 1024)
      throw new Error('Fish voice controls exceed their size limit.');
    const validate = compiledValidator(tool.inputSchema);
    if (!validate(args))
      throw new Error('These voice settings do not match Fish’s live controls: ' + JSON.stringify(validate.errors));
    return syncValueHash([tool.name, tool.description ?? '', tool.inputSchema]);
  }
  private insert(kind: string, tool: string, key: string, payload: string, schema: string, status: string) {
    return this.store.db
      .transaction(() => {
        const previous = this.store.db.query('SELECT * FROM fish_voice_tasks WHERE key=?').get(key) as Row | null;
        if (previous) {
          if (previous.payload !== payload || previous.kind !== kind || previous.tool !== tool)
            throw new Error('This voice request already names different immutable work.');
          return this.view(previous.id);
        }
        if ((this.store.db.query('SELECT COUNT(*) AS n FROM fish_voice_tasks').get() as {n: number}).n >= 1000)
          throw new Error('The voice operation journal reached its retained-operation limit.');
        const id = crypto.randomUUID();
        this.store.db
          .query('INSERT INTO fish_voice_tasks VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,?,?)')
          .run(id, kind, tool, key, payload, schema, status, '', Date.now());
        return this.view(id);
      })
      .immediate();
  }
  async prepareReference(value: unknown) {
    const v = z
        .object({
          hash: sha,
          label: z.string().trim().min(1).max(200).default('Reference recording'),
          args: z.record(z.unknown()),
          requestKey: z.string().min(1).max(128),
        })
        .strict()
        .parse(value),
      audio = this.audio.status(v.hash);
    if (!audio.ready || audio.bytes > 64 * 1024 * 1024 || audio.duration > 120)
      throw new Error('Upload a verified voice reference of at most two minutes and 64 MiB.');
    const payload = stableJSON(v),
      prior = this.store.db.query('SELECT * FROM fish_voice_tasks WHERE key=?').get(v.requestKey) as Row | null;
    if (prior) return this.insert('upload', 'get_upload_url', v.requestKey, payload, prior.schema, 'draft');
    const signature = await this.schema('get_upload_url', v.args);
    return this.insert('upload', 'get_upload_url', v.requestKey, payload, signature, 'draft');
  }
  async propose(value: unknown) {
    const v = draft.parse(value);
    if (Buffer.byteLength(stableJSON(v)) > 65536) throw new Error('Voice settings exceed their bound.');
    const args = JSON.parse(JSON.stringify(v.args)),
      refs = v.bindings.map(b => {
        const ref = this.store.db.query('SELECT * FROM fish_voice_references WHERE id=?').get(b.reference) as {
          id: string;
          hash: string;
          url: string;
          duration: number;
        } | null;
        if (!ref || this.row(ref.id).status !== 'completed' || !this.row(ref.id).consent)
          throw new Error('Finish uploading the selected reference recording first.');
        pointer(args, b.pointer, ref.url);
        return ref;
      });
    if (['create_voice_clone', 'verify_voice_clone'].includes(v.tool) && !refs.length)
      throw new Error('Bind an uploaded reference recording before preparing a clone or verification.');
    const approvedURLs = new Set(refs.map(r => r.url));
    if (strings(args).some(s => /^https?:\/\//.test(s) && !approvedURLs.has(s)))
      throw new Error('Use only the bound verified reference URLs for voice work.');
    if (v.tool === 'verify_voice_clone') {
      if (!v.parent) throw new Error('Choose the clone’s verification-required receipt.');
      const parent = this.row(v.parent),
        info = parent.result ? resultInfo(JSON.parse(parent.result)) : null;
      if (parent.status !== 'completed' || !info?.verificationRequired || !info.prompt || !info.voiceId)
        throw new Error('Fish must return an exact verification prompt and voice identity first.');
      const voiceKey = ['voice_id', 'model_id', 'id'].find(key => args[key] === info.voiceId);
      if (!voiceKey) throw new Error('The verification settings must name the exact voice in that receipt.');
      const before = JSON.parse(parent.payload).references ?? [],
        completed = this.sequence(parent.id);
      if (
        !completed ||
        refs.some(r => before.some((old: any) => old.hash === r.hash) || this.sequence(r.id) <= completed)
      )
        throw new Error(
          'Import and approve a different recording after Fish returns its exact verification sentence. The clone sample cannot be reused for verification.',
        );
    }
    const payload = stableJSON({
        ...v,
        args,
        references: refs.map(r => ({
          id: r.id,
          hash: r.hash,
          duration: r.duration,
          label: JSON.parse(this.row(r.id).payload).label ?? 'Reference recording',
        })),
      }),
      prior = this.store.db.query('SELECT * FROM fish_voice_tasks WHERE key=?').get(v.requestKey) as Row | null;
    if (prior) return this.insert('voice', v.tool, v.requestKey, payload, prior.schema, 'draft');
    const signature = await this.schema(v.tool, args);
    return this.insert('voice', v.tool, v.requestKey, payload, signature, 'draft');
  }
  approve(id: string, value: unknown) {
    const v = z
      .object({
        speaker: z.string().trim().min(1).max(160),
        rights: z.literal(true),
        actualSpeaker: z.boolean().default(false),
        prompt: z.string().max(2000).default(''),
      })
      .strict()
      .parse(value);
    return this.store.db
      .transaction(() => {
        const row = this.row(id),
          payload = JSON.parse(row.payload);
        if (!['voice', 'upload'].includes(row.kind)) throw new Error('This is not an approvable voice operation.');
        if (row.status !== 'draft') {
          if (row.consent) {
            const {signed, ...before} = JSON.parse(row.consent);
            if (stableJSON(before) === stableJSON(v)) return this.view(id);
          }
          throw new Error('The consent or operation is already recorded.');
        }
        if (row.tool === 'verify_voice_clone') {
          const parent = this.row(payload.parent),
            info = parent.result ? resultInfo(JSON.parse(parent.result)) : null;
          if (!v.actualSpeaker || !info?.prompt || v.prompt !== info.prompt)
            throw new Error(
              'The actual speaker must record Fish’s exact returned sentence. Agent-generated or substituted verification is not accepted.',
            );
        }
        this.store.db
          .query("UPDATE fish_voice_tasks SET status='queued',consent=? WHERE id=? AND status='draft'")
          .run(stableJSON({...v, signed: Date.now()}), id);
        return this.view(id);
      })
      .immediate();
  }
  private sequence(id: string) {
    return (
      (
        this.store.db.query('SELECT sequence FROM fish_voice_completions WHERE operation=?').get(id) as {
          sequence: number;
        } | null
      )?.sequence ?? 0
    );
  }
  cancel(id: string) {
    return this.store.db
      .transaction(() => {
        const row = this.row(id);
        if (row.status === 'cancelled') return this.view(id);
        if (!['draft', 'queued'].includes(row.status))
          throw new Error(
            'This voice request was already dispatched. Inspect Fish’s result before starting separate work.',
          );
        const changed = this.store.db
          .query("UPDATE fish_voice_tasks SET status='cancelled' WHERE id=? AND status IN ('draft','queued')")
          .run(id);
        if (changed.changes !== 1)
          throw new Error('This operation was claimed before cancellation. Inspect its result.');
        return this.view(id);
      })
      .immediate();
  }
  view(id: string) {
    const row = this.row(id),
      payload = JSON.parse(row.payload),
      result = row.result ? JSON.parse(row.result) : null,
      info = result ? resultInfo(result) : {voiceId: '', verificationRequired: false, verified: false, prompt: ''};
    if (row.tool === 'verify_voice_clone' && payload.parent && !info.prompt) {
      const parent = this.row(payload.parent);
      if (parent.result) info.prompt = resultInfo(JSON.parse(parent.result)).prompt;
    }
    return {
      id: row.id,
      kind: row.kind,
      tool: row.tool,
      status: row.status,
      error: row.error,
      created: row.created,
      schema: row.schema,
      ...info,
      references:
        row.kind === 'upload'
          ? [
              {
                id: row.id,
                hash: payload.hash,
                duration: this.audio.status(payload.hash).duration ?? 0,
                label: payload.label ?? 'Reference recording',
              },
            ]
          : (payload.references ?? []),
      reference: row.kind === 'upload' && row.status === 'completed' ? row.id : '',
      settings: JSON.stringify(redact(payload.args)).slice(0, 65536),
      receipt: row.receipt ? JSON.stringify({provider: 'fish', tool: row.tool, retained: true}) : '',
      result: result ? JSON.stringify(redact(result)).slice(0, 12000) : '',
      consented: !!row.consent,
    };
  }
  list() {
    return {
      items: (
        this.store.db.query('SELECT id FROM fish_voice_tasks ORDER BY rowid DESC LIMIT 100').all() as {id: string}[]
      ).map(r => this.view(r.id)),
    };
  }
  /** Lane recovery (run by `BackgroundEngine` inside the adopting lease): an interrupted dispatch is never replayed. */
  recover() {
    return this.store.db
      .query(
        "UPDATE fish_voice_tasks SET status='needs_review',error='The service restarted during this operation. Inspect Fish’s voice library and the retained receipt; it will not resubmit automatically.' WHERE status='submitting'",
      )
      .run().changes;
  }
  tick(capture: () => Fence) {
    if (this.active) return this.active;
    let owned: Fence, row: Row | null;
    try {
      owned = capture();
      row = owned(() => {
        const row = this.store.db
          .query("SELECT * FROM fish_voice_tasks WHERE status='queued' ORDER BY rowid LIMIT 1")
          .get() as Row | null;
        if (!row) return null;
        const changed = this.store.db
          .query("UPDATE fish_voice_tasks SET status='submitting' WHERE id=? AND status='queued'")
          .run(row.id);
        return changed.changes === 1 ? row : null;
      });
    } catch (err) {
      log.warn('Fish voice tick could not claim work.', {err});
      return Promise.resolve();
    }
    if (!row) return Promise.resolve();
    this.active = this.execute(row, owned).finally(() => {
      this.active = null;
    });
    return this.active;
  }
  /** Voice operations are an adapter of the provider journal's fenced execution (ARCH-5). */
  private execute(row: Row, owned: Fence) {
    return executeClaimed<VoiceOutcome>({
      task: row.id,
      lane: 'voices',
      owned,
      run: () => this.run(row, owned),
      record: outcome => this.record(row.id, outcome),
      failed: error => this.record(row.id, {kind: 'uncertain', reason: message(error), receipt: null}),
      retainOrphan: outcome => this.retainOrphan(row.id, outcome),
    });
  }
  private record(id: string, outcome: VoiceOutcome) {
    if (outcome.kind === 'completed')
      this.store.db
        .transaction(() => {
          this.store.db
            .query("UPDATE fish_voice_tasks SET status='completed',result=?,error='' WHERE id=?")
            .run(JSON.stringify(outcome.result), id);
          this.store.db.query('INSERT OR IGNORE INTO fish_voice_completions(operation) VALUES(?)').run(id);
        })
        .immediate();
    else
      this.store.db
        .query('UPDATE fish_voice_tasks SET status=?,error=? WHERE id=?')
        .run(outcome.kind === 'rejected' ? 'rejected' : 'needs_review', outcome.reason.slice(0, 2000), id);
  }
  private async retainOrphan(id: string, outcome: VoiceOutcome) {
    log.warn('Fish voice task outcome could not be recorded; retaining any receipt as an orphan.', {
      task: id,
      outcome: outcome.kind,
    });
    const receipt = outcome.kind === 'rejected' ? null : outcome.receipt;
    if (receipt)
      await writeFile(
        join(this.store.dir, 'fish-voice-orphan-' + id + '-' + crypto.randomUUID() + '.json'),
        JSON.stringify(receipt),
        {mode: 0o600},
      );
  }
  /** Failures before the single Fish call are definite rejections; anything after it is uncertain and keeps its receipt. */
  private async run(row: Row, owned: Fence): Promise<VoiceOutcome> {
    let payload: any;
    try {
      payload = JSON.parse(row.payload);
      const signature = await this.schema(row.tool, payload.args);
      if (signature !== row.schema)
        throw new Error('Fish changed its live voice controls. Prepare a new draft and review those settings.');
      if (row.kind === 'upload') await this.audio.repair(payload.hash);
      owned(() => {});
    } catch (e) {
      return {kind: 'rejected', reason: message(e)};
    }
    let receipt: unknown = null;
    try {
      const response = await this.fish.call(row.tool, payload.args);
      receipt = response;
      const body = JSON.stringify(response);
      if (Buffer.byteLength(body) > 2 * 1024 * 1024)
        throw new Error('Fish returned an oversized voice receipt. Inspect the account before retrying.');
      owned(() => this.store.db.query('UPDATE fish_voice_tasks SET receipt=? WHERE id=?').run(body, row.id));
      const result = unpack(response),
        value = result.data && typeof result.data === 'object' ? result.data : result;
      if (row.kind === 'upload') {
        const uploadURL = publicLink.parse(value.upload_url),
          fileURL = publicLink.parse(value.file_url);
        owned(() =>
          this.store.db
            .transaction(() => {
              const old = this.store.db.query('SELECT hash FROM fish_voice_slots WHERE url=?').get(fileURL) as {
                hash: string;
              } | null;
              if (old && old.hash !== payload.hash)
                throw new Error(
                  'Fish reused a retained reference URL for different audio. The original reference is preserved.',
                );
              this.store.db.query('INSERT OR IGNORE INTO fish_voice_slots VALUES(?,?)').run(fileURL, payload.hash);
            })
            .immediate(),
        );
        await this.upload(uploadURL, this.audio.path(payload.hash), payload.hash);
        owned(() => {
          const audio = this.audio.status(payload.hash);
          this.store.db
            .query('INSERT OR IGNORE INTO fish_voice_references VALUES(?,?,?,?)')
            .run(row.id, payload.hash, fileURL, audio.duration);
        });
      }
      return {kind: 'completed', receipt, result};
    } catch (e) {
      return {kind: 'uncertain', reason: message(e), receipt};
    }
  }
  async close() {
    await this.active;
  }
}
