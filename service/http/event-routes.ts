/** GET /v1/events: the live change feed (live.ts, docs/LIVE-SYNC.md) for the apps and the console. */
import {liveStream, type LiveBus} from '../live';
import type {OwnerAuth} from './auth';
import {route, type Route} from './routes';

export function eventRoutes(live: LiveBus, auth: OwnerAuth): Route[] {
  return [
    // `since` resumes after the last change the client applied ("<epoch>:<seq>"); an EventSource sends its
    // Last-Event-ID instead. The owner credential is checked again at each heartbeat, so revoking a device or a
    // console session's expiry ends its stream.
    route('owner', 'GET', '/v1/events', ({req, url, device}) =>
      liveStream(live, {
        cursor: url.searchParams.get('since') ?? req.headers.get('last-event-id'),
        device: device?.id ?? '',
        still: () => auth.owner(req) !== null,
      }),
    ),
  ];
}
