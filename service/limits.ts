/** Service-wide limits in one place. Existing constants are re-exported from their owning modules. */

/**
 * Default Fish credit limit for installs where the owner has not set one. The configured limit
 * (`Store.fishLimit()`, set through `POST /v1/providers/settings`) is what is enforced.
 */
export const FISH_CREDIT_CAP = 10000;
/** Largest Fish credit limit the owner may set. */
export const FISH_CREDIT_LIMIT_MAX = 1000000000;
/** Both provider tables require integers. This Fish-only value fails closed on older servers. */
export const FISH_UNLIMITED_DB = -1;
/** Largest accepted HTTP request body (Bun.serve maxRequestBodySize). */
export const REQUEST_BODY_BYTES = 20 * 1024 * 1024;

/** Media import ceilings: bytes, seconds, downloadMs, processMs, outputBytes. */
export {limits as MEDIA_LIMITS} from './media';
/** Resumable sync-audio part size and per-blob ceiling. */
export {CHUNK as SYNC_AUDIO_CHUNK_BYTES, LIMIT as SYNC_AUDIO_MAX_BYTES} from './sync-audio';
/** Cloud-sync archive and response ceilings shared with the native client. */
export {SYNC_ARCHIVE_BYTES, SYNC_RESPONSE_BYTES} from '../studio/sync-limits';
/** Per-request transcription upload ceiling. */
export {transcriptionBytes as TRANSCRIPTION_UPLOAD_BYTES} from './providers/speech-requests';
/** Service-side mix render ceilings (duration, decoded sources, output bytes, processing time). */
export {RENDER_LIMITS} from './renders';
