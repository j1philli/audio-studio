// The system's media integration through the native player: what Now Playing shows, the media
// commands the system delivered (already applied to the player), and the playback moment a Live
// Activity's Fix link opens at. Part of the data module composed in app.ts.
import type {Result, Sources} from './app.contract.d.ts';
import {errorMessage} from './reply';

/** The native module's `changed` topic for both Now Playing and media commands. */
const MEDIA_TOPIC = 'studio.media';
const idle: Result<'mediaState'> = {
  session: '',
  seq: 0,
  source: '',
  paused: true,
  seekSeq: 0,
  seekAt: 0,
  published: false,
  title: '',
  artist: '',
  album: '',
  duration: 0,
  elapsed: 0,
  rate: 0,
};
const text = (v: unknown) => (typeof v === 'string' ? v : '');
const number = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export const mediaSources = {
  mediaState: async (_args, _store, _storage, native) => {
    if (!native?.available) return idle;
    native.watch(MEDIA_TOPIC);
    const r = native.call({op: 'media'});
    return {
      session: text(r.session),
      seq: number(r.seq),
      source: text(r.source),
      paused: r.paused !== false,
      seekSeq: number(r.seekSeq),
      seekAt: number(r.seekAt),
      published: r.published === true,
      title: text(r.title),
      artist: text(r.artist),
      album: text(r.album),
      duration: number(r.duration),
      elapsed: number(r.elapsed),
      rate: number(r.rate),
    };
  },
  describeNowPlaying: async ([source, title, artist, kind, episode], _store, _storage, native) => {
    if (!native?.available) return {ok: true, error: ''};
    try {
      await native.later({op: 'nowPlaying', source, title, artist, kind, episode});
      return {ok: true, error: ''};
    } catch (e) {
      return {ok: false, error: errorMessage(e)};
    }
  },
  fixMoment: async ([source], _store, _storage, native) => {
    const none = {ok: false, error: '', source, at: 0, playing: false};
    if (!native?.available) return none;
    try {
      const r = await native.later({op: 'moment', source});
      return {ok: r.ok === true, error: '', source: text(r.source), at: number(r.at), playing: r.playing === true};
    } catch (e) {
      return {...none, error: errorMessage(e)};
    }
  },
} satisfies Partial<Sources>;
