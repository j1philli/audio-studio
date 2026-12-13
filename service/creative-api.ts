import {currentProject, openDocument} from '../studio/model';
import {PronunciationAudio} from './pronunciation-audio';
/** Agent-discoverable research memory and sourced music, with owner selection. */
import {BULK_PRONUNCIATION_LIMIT, ShowResources} from './show-resources';
import {MusicLibrary, type MusicLibraryItem} from './music-library';
import {createReadStream} from 'node:fs';
import type {Store} from './store';
import type {Production} from './production';
import type {AudioStore} from './sync-audio';
import type {HTTPTransport} from './providers/http-result';
import {Forbidden, NotFound} from './errors';
import {callerScope, outOfScope} from './resource-scope';
import {newRequestId} from './log';
import {errorResponse, readJson} from './http/respond';
import {
  cursorArg,
  defineTool,
  encodeCursor,
  nextCursor,
  out,
  pagePosition,
  uuid,
  z,
  type ToolContext,
  type ToolDefinition,
} from './mcp/registry';
const text = (max: number) => z.string().max(max),
  url = () => z.url().max(2000),
  requestKey = () => z.string().min(1).max(128);
const statusSchema = z.enum(['pending', 'researched', 'chosen']);
const sourceSchema = z
  .object({
    url: url()
      .optional()
      .describe(
        'Public HTTPS page. Required for dictionary, recording and article. Omit for owner, speaker or internal evidence that has no public page.',
      ),
    title: text(300),
    excerpt: text(1000),
    retrieved: z.number().int().min(0).describe('When the evidence was read or recorded (epoch ms).'),
    kind: z
      .enum(['dictionary', 'recording', 'article', 'owner', 'speaker', 'internal'])
      .describe(
        'dictionary/recording/article cite a public page. owner = the show owner’s by-ear call; speaker = the named person’s own statement; internal = an internal document. These three need no url.',
      ),
    reference: text(500)
      .optional()
      .describe(
        'Where non-public evidence lives (file path, document or database name, "by ear, Nov 19"). Never fetched.',
      ),
    audio: url().optional(),
  })
  .strict();
const alternativeSchema = z
  .object({
    id: uuid(),
    rendering: text(300),
    notation: z.enum(['respelling', 'ipa', 'provider']),
    note: text(1000),
    sources: z.array(sourceSchema).min(1).max(12),
  })
  .strict();
const entrySchema = z
  .object({
    id: uuid(),
    term: text(160),
    locale: text(50),
    meaning: text(1000),
    alternatives: z.array(alternativeSchema).max(20),
    chosen: uuid().nullable(),
    status: statusSchema
      .optional()
      .describe(
        'Optional. Derived on save: chosen when chosen is set, pending when there are no alternatives, else researched. Send pending to keep an entry with alternatives marked as still needing research.',
      ),
    chosenBy: z
      .union([
        z.object({kind: z.literal('owner')}).strict(),
        z.object({kind: z.literal('agent'), connection: z.string().max(64), label: z.string().max(160)}).strict(),
      ])
      .optional()
      .describe('Read-only: who made the current choice. Set by the service; a value sent here is ignored.'),
    chosenAt: z.number().int().min(0).optional().describe('Read-only: when the current choice was made (epoch ms).'),
    revision: z.number().int().min(0),
  })
  .strict();
const saveSchema = z
  .object({show: uuid(), expectedRevision: z.number().int().min(0), requestKey: requestKey(), entry: entrySchema})
  .strict();
const bulkSchema = z
  .object({
    showId: uuid(),
    expectedRevision: z.number().int().min(0),
    requestKey: requestKey(),
    entries: z.array(entrySchema).min(1).max(BULK_PRONUNCIATION_LIMIT),
  })
  .strict();
export class CreativeApi {
  readonly resources: ShowResources;
  readonly music: MusicLibrary;
  readonly reference: PronunciationAudio;
  private readonly production: Production;
  private readonly store: Store;
  constructor(
    store: Store,
    production: Production,
    audio: AudioStore,
    transport?: HTTPTransport,
    download?: (url: string) => Promise<Response>,
  ) {
    this.resources = new ShowResources(store.db, id => {
      production.show(id);
    });
    this.production = production;
    this.store = store;
    this.music = new MusicLibrary(store, audio, transport, download);
    this.reference = new PronunciationAudio(store, this.resources, audio, download);
  }
  /** Round 6: lines with audio that still carry another rendering of these entries (set by the server). */
  affected: (
    show: string,
    entries: string[],
  ) => {
    episodes: number;
    lines: number;
    byEpisode: {episodeId: string; lineIds: string[]}[];
  } = () => ({episodes: 0, lines: 0, byEpisode: []});
  /** Whether agent connections may choose this show's pronunciations (owner setting; default true). */
  agentsMaySelect(show: string) {
    return this.production.show(show).agentsMaySelectPronunciations !== false;
  }
  /** Show memory plus the owner's agent-choice setting, as the owner's app reads it. */
  memory(show: string, filter?: {status?: 'pending' | 'researched' | 'chosen'}) {
    return {...this.resources.read(show, filter), agentsMaySelectPronunciations: this.agentsMaySelect(show)};
  }
  /** select_show_pronunciation: the owner always; an agent when the show allows it (R3). */
  select(value: {show: string} & Record<string, unknown>, context: ToolContext) {
    if (context.owner) return this.resources.remember(value, true);
    if (!context.principal) throw new Forbidden('The owner chooses show pronunciation memory.');
    if (!this.agentsMaySelect(value.show))
      throw new Forbidden(
        'The owner turned off agent pronunciation choices for this show. Save evidence with save_pronunciation_evidence and ask the owner to choose.',
        {code: 'agent_choices_off'},
      );
    return this.resources.remember(value, false, {
      connection: context.principal.id,
      label: context.principal.label,
    });
  }
  /** Imports a music source and returns its protected sync-audio URL. */
  async importMusic(value: unknown) {
    const result = await this.music.import(value);
    return {...result, audio: {...result.audio, url: '/v1/sync/audio/' + result.audio.hash + '/file'}};
  }
  /** Imports the owner's own licensed track from a finished sync audio upload, with its license record. */
  async importOwnerMusic(value: unknown) {
    const result = await this.music.importOwner(value);
    return {...result, audio: {...result.audio, url: '/v1/sync/audio/' + result.audio.hash + '/file'}};
  }
  /** Retained music usable by [MUSIC: …] cues, optionally filtered by origin and a case-insensitive query. */
  library(
    source: 'all' | 'owner' | 'openverse' = 'all',
    query = '',
    includeHidden = false,
  ): {items: MusicLibraryItem[]} {
    const q = query.trim().toLocaleLowerCase();
    return {
      items: this.music
        .library(includeHidden)
        .filter(i => source === 'all' || i.source === source)
        .filter(
          i =>
            !q ||
            [i.title, i.creator, i.license, i.ownerLicense?.licensor ?? ''].some(f =>
              f.toLocaleLowerCase().includes(q),
            ),
        ),
    };
  }
  /** A version also retains past audio for undo. Only count references in the active timeline. */
  private liveEpisodes(sources: Set<string>) {
    const rows = this.store.db
      .query(
        `SELECT h.episode, json_extract(e.data,'$.title') AS title, v.body
         FROM cloud_heads h JOIN cloud_versions v ON v.id=h.version JOIN episodes e ON e.id=h.episode
         WHERE EXISTS (SELECT 1 FROM json_each(?) AS src WHERE instr(v.body,src.value)>0)
           AND NOT EXISTS (SELECT 1 FROM episode_tombstones t WHERE t.episode=h.episode)
           AND NOT EXISTS (SELECT 1 FROM show_tombstones s WHERE s.show=json_extract(e.data,'$.show.id'))
         ORDER BY json_extract(e.data,'$.created'),e.rowid`,
      )
      .iterate(JSON.stringify([...sources])) as IterableIterator<{episode: string; title: string; body: string}>;
    const uses = [];
    for (const row of rows) {
      const project = currentProject(openDocument(JSON.parse(row.body).document)),
        assets = new Set(project.assets.filter(a => sources.has(a.src)).map(a => a.id));
      if (project.segments.some(s => assets.has(s.assetId))) uses.push({episodeId: row.episode, title: row.title});
    }
    return uses;
  }
  /** hide_music_track: soft-hides or unhides a retained track, recording who did it and why. */
  hide(v: {trackId: string; hidden: boolean; reason?: string}, context: ToolContext) {
    const scope = callerScope(context);
    if (scope)
      throw outOfScope(
        'Changing shared music visibility requires access to all shows. Ask the owner to hide or restore this track.',
        scope,
      );
    const by =
      context.owner || !context.principal
        ? {kind: 'owner' as const, id: 'owner', label: 'Owner'}
        : {kind: 'agent' as const, id: context.principal.id, label: context.principal.label};
    const {record, changed, hiddenAt} = this.music.setHidden(v.trackId, v.hidden, by, v.reason ?? '');
    return {
      trackId: record.id,
      title: record.credit.title,
      source: record.credit.catalog === 'owner' ? ('owner' as const) : ('openverse' as const),
      hidden: hiddenAt !== null,
      changed,
      hiddenAt,
      liveEpisodes: this.liveEpisodes(this.music.recordingSources(record.id)),
    };
  }
  /** Openverse search, the owner's own library, or both (owner matches first, on the first page only). */
  async search(query: string, source: 'all' | 'owner' | 'openverse', page?: number) {
    const owner =
      source === 'openverse' || (page ?? 1) > 1
        ? []
        : this.music.searchOwner(query).map(i => ({
            id: i.id,
            source: 'owner' as const,
            title: i.title,
            creator: i.creator,
            license: i.license,
            licensor: i.ownerLicense?.licensor ?? '',
            duration: i.duration,
            retained: true,
          }));
    if (source === 'owner') return {query, page: 1, hasMore: false, items: owner};
    const found = await this.music.search({query, ...(page ? {page} : {})});
    return {...found, items: [...owner, ...found.items.map(i => ({...i, source: 'openverse' as const}))]};
  }
  async fetch(req: Request, requestId: string = newRequestId()): Promise<Response> {
    const url = new URL(req.url),
      p = url.pathname;
    try {
      if (p === '/v1/pronunciation/audio' && req.method === 'POST')
        return Response.json(await this.reference.retain(await readJson(req)));
      const show = /^\/v1\/shows\/([a-f0-9-]{36})\/pronunciations$/.exec(p);
      if (show) {
        if (req.method === 'GET') {
          const status = url.searchParams.get('status');
          return Response.json(this.memory(show[1], status ? {status: status as never} : undefined));
        }
        if (req.method === 'POST') {
          this.resources.remember({...(await readJson(req)), show: show[1]}, true);
          return Response.json(this.memory(show[1]));
        }
      }
      if (p === '/v1/music/search' && req.method === 'GET')
        return Response.json(
          await this.music.search({
            query: url.searchParams.get('q'),
            page: url.searchParams.has('page') ? Number(url.searchParams.get('page')) : 1,
          }),
        );
      if (p === '/v1/music/import' && req.method === 'POST')
        return Response.json(await this.importMusic(await readJson(req)));
      if (p === '/v1/music/owner' && req.method === 'POST')
        return Response.json(await this.importOwnerMusic(await readJson(req)));
      if (p === '/v1/music/library' && req.method === 'GET') {
        const source = url.searchParams.get('source') ?? 'all';
        if (!['all', 'owner', 'openverse'].includes(source)) throw new NotFound('Unknown music library source.');
        return Response.json(this.library(source as 'all', url.searchParams.get('q') ?? ''));
      }
      const license = /^\/v1\/music\/licenses\/([a-f0-9]{64})$/.exec(p);
      if (license && req.method === 'GET') {
        // Hidden tracks keep their license record: versions that play them still need it.
        const document = this.music
          .library(true)
          .map(i => i.ownerLicense?.document)
          .find(d => d?.hash === license[1]);
        if (!document) throw new NotFound('No retained music license document has this identity.');
        return new Response(createReadStream(this.music.licensePath(document.hash)) as any, {
          headers: {
            'Content-Type': document.contentType + (document.contentType === 'text/plain' ? '; charset=utf-8' : ''),
            'Content-Length': String(document.bytes),
            'Content-Disposition': `attachment; filename="${document.name.replace(/[^\w. -]/g, '_')}"`,
            'Cache-Control': 'private, max-age=31536000, immutable',
          },
        });
      }
      const status = /^\/v1\/music\/imports\/([^/]+)$/.exec(p);
      if (status && req.method === 'GET') return Response.json(this.music.status(decodeURIComponent(status[1])));
      throw new NotFound('Creative audio resource not found.');
    } catch (e) {
      return errorResponse(e, requestId);
    }
  }
}
const readOnly = {readOnlyHint: true},
  idempotent = {idempotentHint: true};
const toolSave = saveSchema.omit({show: true}).extend({showId: uuid()});
const memory = out({
  show: z.string(),
  revision: z.number().int(),
  pronunciations: z.array(
    out({
      id: z.string(),
      term: z.string(),
      chosen: z.string().nullable(),
      status: statusSchema.describe('pending = needs research; researched = alternatives, none chosen; chosen.'),
      chosenBy: z
        .unknown()
        .optional()
        .describe('Who made the current choice: {kind: "owner"} or {kind: "agent", connection, label}.'),
      chosenAt: z.number().optional().describe('When the current choice was made (epoch ms).'),
    }),
  ),
});
const replayNote =
  ' Idempotent: resend the same evidence with the same requestKey after a lost reply and the original result is returned, even if expectedRevision has since moved; the fingerprint ignores expectedRevision, entry revision and source `retrieved` times. Different evidence under a used requestKey is refused.';
/** Pronunciation research memory and sourced-music MCP tools. Agents with the generate scope may select (R3). */
export function creativeTools(creative: CreativeApi): ToolDefinition[] {
  return [
    defineTool({
      name: 'retain_pronunciation_audio',
      access: 'generate',
      archived: 'none',
      scope: v => ({show: v.showId}),
      description:
        'Download one audio URL already cited in a show pronunciation alternative (source = index into its sources) and keep it as verified evidence for offline A/B listening. Does not generate audio, select a rendering, change an episode or consume model credits.',
      annotations: idempotent,
      input: z
        .object({
          showId: uuid(),
          entry: uuid(),
          alternative: uuid(),
          source: z.number().int().min(0).max(11),
          requestKey: requestKey(),
        })
        .strict(),
      deprecated: {aliases: {show: 'showId'}},
      handler: ({showId, ...rest}) => creative.reference.retain({...rest, show: showId}),
    }),
    defineTool({
      name: 'get_show_pronunciations',
      access: 'read',
      scope: v => ({show: v.showId}),
      description:
        'Read a show’s recurring pronunciation memory: terms, sourced alternatives, the owner’s chosen rendering and each entry’s status (pending, researched, chosen). Pass status to list only those entries; revision is always the whole memory’s. Evidence is cited research, not a model confidence score. Read this before saving to get the current revision. Chosen renderings (by the owner, or by an agent with select_show_pronunciation) are applied at every generation, quote and retake, always the show’s current pick (see prepare_episode): write the script with normal spellings, since a respelling already in the script matches no term (list_stale_pronunciations finds written-in respellings and audio made before a pick changed).',
      annotations: readOnly,
      input: z.object({showId: uuid(), status: statusSchema.optional()}).strict(),
      deprecated: {aliases: {show: 'showId'}},
      output: memory,
      handler: v => creative.resources.read(v.showId, v.status === undefined ? undefined : {status: v.status}),
    }),
    defineTool({
      name: 'save_pronunciation_evidence',
      access: 'propose',
      archived: 'none',
      scope: v => ({show: v.showId}),
      description:
        'Append sourced pronunciation alternatives to show memory, using expectedRevision from get_show_pronunciations. Agents may research names themselves from official or reputable audio (an official trailer, the speaker, a dictionary recording) and add new names and alternatives without the owner. This tool never selects a rendering (new entries have chosen:null); to choose one, an agent with the generate scope calls select_show_pronunciation (which can also add the entry and its pick in one call). Agents cannot replace prior evidence or rewrite the owner’s term/meaning. Evidence without a public page uses kind owner, speaker or internal with no url (put its location in reference). Save a term with no alternatives, or status pending, to record that it still needs research. For many terms use save_pronunciation_evidence_bulk.' +
        replayNote,
      annotations: idempotent,
      input: toolSave,
      deprecated: {aliases: {show: 'showId'}},
      handler: ({showId, ...rest}, c) => creative.resources.remember({...rest, show: showId}, c.owner),
    }),
    defineTool({
      name: 'save_pronunciation_evidence_bulk',
      access: 'propose',
      archived: 'none',
      scope: v => ({show: v.showId}),
      description:
        `Save up to ${BULK_PRONUNCIATION_LIMIT} pronunciation entries in one call with one expectedRevision; the memory revision increases by exactly one. All or nothing: if any entry is invalid or breaks the agent rules of save_pronunciation_evidence, nothing is written and the error lists every refused item (index, id, term, message) in itemErrors. Returns the new revision and each saved entry’s id, term, status and revision.` +
        replayNote,
      annotations: idempotent,
      input: bulkSchema,
      output: out({
        show: z.string(),
        revision: z.number().int(),
        saved: z.number().int(),
        entries: z.array(out({id: z.string(), term: z.string(), status: statusSchema, revision: z.number().int()})),
      }),
      handler: ({showId, ...rest}, c) => creative.resources.rememberMany({...rest, show: showId}, c.owner),
    }),
    defineTool({
      name: 'select_show_pronunciation',
      access: 'generate',
      archived: 'none',
      scope: v => ({show: v.showId}),
      description:
        'Choose the show’s rendering for a pronunciation entry: send the entry from get_show_pronunciations (with expectedRevision) with chosen set to one of its alternative ids. The owner may edit anything. An agent credential needs the generate scope and a show in its scope, and the show’s owner setting agentsMaySelectPronunciations must be on (the default; the owner can turn it off in the app or with save_show): an agent may choose or re-choose an alternative and append sourced alternatives, but cannot change the term, locale, meaning or existing evidence, cannot clear a choice and cannot replace a choice the owner made (code owner_choice); the owner can override any agent choice at any time. The service records who chose (chosenBy: {kind: "owner"} or {kind: "agent", connection, label}) and when (chosenAt); the owner’s app shows “Chosen by <label>”. An agent may also add a brand-new name and choose its pick in one call (a new entry with chosen set), after researching it from official or reputable audio; every pick change is recorded with who made it. Choosing a spelling does not fabricate provider support or regenerate audio: every later quote, generation and retake of any episode of the show uses the new pick. The reply adds affected {episodes, lines, byEpisode: [{episodeId, lineIds}]}: the lines with audio that still carry another rendering of this entry (list_stale_pronunciations has the details); nothing is queued.' +
        replayNote,
      annotations: idempotent,
      input: toolSave,
      deprecated: {aliases: {show: 'showId'}},
      // MCP-only: the owner's HTTP route keeps its reply, which the app parses strictly.
      handler: ({showId, ...rest}, c) => ({
        ...creative.select({...rest, show: showId}, c),
        affected: creative.affected(showId, [rest.entry.id]),
      }),
    }),
    defineTool({
      name: 'find_music_sources',
      access: 'read',
      scope: 'global',
      description:
        'Search music. source "openverse" searches real public audio (cc0/by/by-sa only) with creator, landing page, license and attribution; pass an item’s id as sourceId to import_music_source. source "owner" searches the owner’s own licensed tracks (from import_owner_music), already retained: cite their id in a [MUSIC: …] cue. "all" (default) lists owner matches first, then Openverse. Each item has source "owner" or "openverse". Follow nextCursor for more Openverse results (up to 20 pages of 12).',
      annotations: readOnly,
      input: z
        .object({
          query: z.string().min(1).max(160),
          source: z.enum(['all', 'owner', 'openverse']).default('all'),
          cursor: cursorArg().optional(),
        })
        .strict(),
      deprecated: {params: {page: z.number().int().min(1).max(20).optional()}, notes: ['`page` → use `cursor`']},
      output: out({
        query: z.string(),
        page: z.number().int(),
        hasMore: z.boolean(),
        items: z.array(out({id: z.string()})),
        nextCursor: nextCursor(),
      }),
      handler: async v => {
        const page = pagePosition(
          'find_music_sources',
          v.cursor,
          z.object({query: z.literal(v.query), page: z.number().int().min(2).max(20)}).strict(),
          {name: 'page', value: v.page === undefined ? undefined : {query: v.query, page: v.page}},
        );
        const result = await creative.search(v.query, v.source, page?.page);
        return {
          ...result,
          nextCursor: result.hasMore
            ? encodeCursor('find_music_sources', {query: v.query, page: result.page + 1})
            : null,
        };
      },
    }),
    defineTool({
      name: 'import_music_source',
      access: 'generate',
      archived: 'none',
      scope: 'global',
      description:
        'Retain a verified original music source (sourceId from find_music_sources) with its attribution as stereo PCM audio. Does not generate music, change a timeline or publish an episode. Persist requestKey first; poll get_music_import with it. Downloading the returned protected audio URL also needs read scope.',
      annotations: idempotent,
      input: z.object({sourceId: uuid(), requestKey: requestKey()}).strict(),
      deprecated: {aliases: {id: 'sourceId'}},
      handler: ({sourceId, ...rest}) => creative.importMusic({...rest, id: sourceId}),
    }),
    defineTool({
      name: 'import_owner_music',
      access: 'generate',
      archived: 'none',
      scope: 'global',
      description:
        'Add one of the owner’s own licensed tracks to the music library. First upload the track as PCM16 WAV with begin_sync_audio_upload (PUT its parts, POST finish), then pass its SHA-256 as audioHash with the license record: licensor, license name and type, a license URL or a text excerpt of the terms, attribution, and territory/expiry if any. A license document (PDF, text, PNG or JPEG, at most 4 MiB, base64) may be attached. The track is normalized to stereo PCM and appears in list_music_library with source "owner"; cite its id or title in a [MUSIC: …] script cue. Persist requestKey first; repeating it returns the same track. Spends no credits.',
      annotations: idempotent,
      input: z
        .object({
          requestKey: requestKey(),
          audioHash: z.string().regex(/^[a-f0-9]{64}$/),
          title: text(300).min(1),
          creator: text(300).optional(),
          source: url().optional().describe('A public HTTPS page for the track, if any.'),
          attribution: text(4000).optional().describe('Credit text to show with the episode.'),
          license: z
            .object({
              licensor: text(300).min(1).describe('Who granted the license (label, library, composer).'),
              name: text(160).min(1).describe('The license or agreement name.'),
              type: z.enum(['library', 'sync', 'commissioned', 'owned', 'creative-commons', 'other']).optional(),
              url: url().optional(),
              excerpt: text(4000).optional().describe('The relevant license terms; required when there is no url.'),
              territory: text(160).optional(),
              expires: z
                .string()
                .regex(/^\d{4}-\d{2}-\d{2}$/)
                .optional()
                .describe('YYYY-MM-DD'),
            })
            .strict(),
          document: z
            .object({
              name: text(200).min(1),
              contentType: z.enum(['application/pdf', 'text/plain', 'image/png', 'image/jpeg']),
              data: z.string().describe('Base64 file contents, at most 4 MiB decoded.'),
            })
            .strict()
            .optional(),
        })
        .strict(),
      handler: v => creative.importOwnerMusic(v),
    }),
    defineTool({
      name: 'list_music_library',
      access: 'read',
      scope: 'global',
      description:
        'List retained music usable in [MUSIC: <id or title> | <action>] script cues: the owner’s own tracks (source "owner", with their license record) and imported Openverse sources (source "openverse"). Each item has loudness {integrated LUFS, truePeak dBTP} at unity, measured at import (older imports are measured on first listing; null until then), which "level auto" cues match to the voices. Optional query filters title, creator, license or licensor.',
      annotations: readOnly,
      input: z
        .object({
          source: z.enum(['all', 'owner', 'openverse']).default('all'),
          query: text(160).optional(),
          includeHidden: z
            .boolean()
            .default(false)
            .describe('Also list tracks taken out of the library with hide_music_track (hidden: true).'),
        })
        .strict(),
      output: out({
        items: z.array(out({id: z.string(), source: z.string(), title: z.string(), hidden: z.boolean()})),
      }),
      handler: async v => {
        // Lazy backfill: imports made before loudness was stored are measured once.
        await creative.music.backfillLoudness(25, v.includeHidden);
        const hidden = creative.music.hiddenIds();
        return {
          items: creative
            .library(v.source, v.query ?? '', v.includeHidden)
            .items.map(i => ({...i, hidden: hidden.has(i.id)})),
        };
      },
    }),
    defineTool({
      name: 'hide_music_track',
      access: 'generate',
      archived: 'none',
      scope: 'global',
      description:
        'Hide a shared track (hidden true, the default) or restore it (hidden false). Agents need generate access without show or episode restrictions. Once the owner hides a track, even one an agent already hid, only the owner can restore it. Hidden tracks stay available for existing versions and usage history. New cues, swaps, search and library listings exclude them unless the listing requests includeHidden. Returns changed, hiddenAt and liveEpisodes covering all imports of this recording. Spends no credits.',
      annotations: idempotent,
      input: z
        .object({
          trackId: uuid().describe('A music library id (list_music_library).'),
          hidden: z.boolean().default(true),
          reason: text(500).optional().describe('Why, for the record (for example "Replaced on Strixhaven 1").'),
        })
        .strict(),
      output: out({
        trackId: z.string(),
        title: z.string(),
        source: z.string(),
        hidden: z.boolean(),
        changed: z.boolean(),
        hiddenAt: z.number().nullable(),
        liveEpisodes: z.array(out({episodeId: z.string(), title: z.string()})),
      }),
      handler: (v, c) => creative.hide(v, c),
    }),
    defineTool({
      name: 'get_music_import',
      access: 'read',
      scope: 'global',
      description: 'Read progress of a music import by the requestKey you sent to import_music_source.',
      annotations: readOnly,
      input: z.object({requestKey: requestKey()}).strict(),
      output: out({
        key: z.string(),
        catalog: z.string(),
        id: z.string(),
        status: z.string(),
        error: z.string().nullable(),
      }),
      handler: v => {
        const status = creative.music.status(v.requestKey);
        if (!status)
          throw new NotFound('No music import uses this requestKey. Call import_music_source with it first.');
        return status;
      },
    }),
  ];
}
