/** Owner route for the app's Review: stored line checks and the latest mix audit of an episode (W12). */
import type {LineChecks} from './line-checks';
import type {AudioAudits} from './audio-audit';
import {json} from './http/respond';
import {ID, pattern, route, type Route} from './http/routes';

export function qaRoutes(checks: LineChecks, audits: AudioAudits): Route[] {
  return [
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/checks`), ({params: [id]}) =>
      json({lines: checks.view(id), audit: audits.latest(id)}),
    ),
  ];
}
