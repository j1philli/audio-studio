/** Real internet audio discovery. A catalog record is provenance, not imported audio. */
import {z} from 'zod';
import {musicCredit, publicLink} from '../studio/creative-resources';
import {boundedJSON, type HTTPTransport} from './providers/http-result';
const audio = z
  .object({
    id: z.string().uuid(),
    title: z.string().nullable(),
    creator: z.string().nullable(),
    url: z.string().nullable(),
    foreign_landing_url: z.string().nullable(),
    license: z.string(),
    license_version: z.string().nullable().optional(),
    license_url: z.string().nullable(),
    attribution: z.string(),
    duration: z.number().nullable().optional(),
  })
  .passthrough();
const searchInput = z
  .object({query: z.string().trim().min(1).max(160), page: z.number().int().min(1).max(20).default(1)})
  .strict();
export function musicCandidate(value: unknown, now = Date.now()) {
  const item = audio.parse(value);
  if (!['cc0', 'by', 'by-sa'].includes(item.license.toLowerCase()))
    throw new Error('This catalog license is outside the supported CC0, BY and BY-SA import policy.');
  const credit = musicCredit.parse({
      id: item.id,
      catalog: 'openverse',
      title: item.title || 'Untitled recording',
      creator: item.creator || '',
      source: item.foreign_landing_url,
      license: item.license,
      licenseVersion: item.license_version || '',
      licenseURL: item.license_url,
      attribution: item.attribution,
      retrieved: now,
    }),
    download = publicLink.parse(item.url);
  return {id: item.id, credit, download, duration: typeof item.duration === 'number' ? item.duration / 1000 : 0};
}
export async function searchMusic(value: unknown, transport: HTTPTransport = fetch) {
  const input = searchInput.parse(value),
    url = new URL('https://api.openverse.org/v1/audio/');
  url.search = new URLSearchParams({
    q: input.query,
    page: String(input.page),
    page_size: '12',
    license: 'cc0,by,by-sa',
  }).toString();
  const response = await transport(url, {
    headers: {Accept: 'application/json', 'User-Agent': 'AudioStudioTrial/0.9 (open-license audio discovery)'},
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok)
    throw new Error(
      response.status === 429
        ? 'Music search is rate limited. Try again later.'
        : 'Music search is unavailable. Saved sources remain available offline.',
    );
  const page = z
    .object({page: z.number().int(), page_count: z.number().int(), results: z.array(z.unknown()).max(12)})
    .passthrough()
    .parse(await boundedJSON(response));
  const items = [];
  for (const value of page.results) {
    try {
      items.push(musicCandidate(value));
    } catch {
      /* Incomplete catalog provenance cannot become an import candidate. */
    }
  }
  return {query: input.query, page: page.page, hasMore: page.page < Math.min(20, page.page_count), items};
}
export async function resolveMusic(id: string, transport: HTTPTransport = fetch) {
  const identifier = z.string().uuid().parse(id),
    response = await transport('https://api.openverse.org/v1/audio/' + identifier + '/', {
      headers: {Accept: 'application/json'},
      signal: AbortSignal.timeout(20000),
    });
  if (!response.ok) throw new Error('The original music source could not be verified.');
  const candidate = musicCandidate(await boundedJSON(response));
  if (candidate.id !== id) throw new Error('The music source returned a different recording.');
  return candidate;
}
