/** One native/service contract, with space for metadata above the archive. */
export const SYNC_ARCHIVE_BYTES = 4 * 1024 * 1024;
export const SYNC_RESPONSE_BYTES = 8 * 1024 * 1024;
export const syncArchiveLimitMessage =
  'This editing archive exceeds the current 4 MiB cloud-sync limit. Your local edits are kept. Reduce the archive before sharing.';
