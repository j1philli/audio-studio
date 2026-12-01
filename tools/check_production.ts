// Deploy smoke check: creates one reusable, ungenerated sample draft. Never calls a paid tool.
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {SAMPLE_SCRIPT} from '../studio/script';
const origin = process.argv[2] || 'https://audio.j1philli.gg';
const token = (await Bun.file('.runtime/pairing-token').text()).trim();
const client = new Client({name: 'production-milestone-check', version: '1'});
try {
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: {headers: {Authorization: `Bearer ${token}`}},
    }),
  );
  const tools = (await client.listTools()).tools.map(t => t.name);
  for (const name of [
    'list_line_takes',
    'request_line_retake',
    'adopt_line_take',
    'resume_episode',
    'list_shows',
    'save_show',
    'prepare_episode',
    'list_episodes',
    'get_episode',
    'generate_episode',
    'fish_voice_schema',
    'search_fish_voices',
  ])
    if (!tools.includes(name)) throw new Error(`Deployment lacks ${name}`);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({name, arguments: args});
    if (result.isError) throw new Error('The service refused ' + name);
    return JSON.parse((result.content as {type: string; text: string}[]).find(c => c.type === 'text')!.text);
  };
  const shows = await call('list_shows', {});
  const show =
    shows.find((s: any) => s.name === 'Signal & Sound') ||
    (await call('save_show', {
      name: 'Signal & Sound',
      cast: [
        {name: 'Maya', voiceId: '', personality: 'Warm, curious host. Conversational and welcoming.'},
        {name: 'Eli', voiceId: '', personality: 'Thoughtful cohost with a dry sense of humor.'},
      ],
    }));
  const draft = await call('prepare_episode', {
    requestKey: 'milestone-script-sample-v1',
    showId: show.id,
    title: 'The first listen · script draft',
    script: SAMPLE_SCRIPT,
    pause: 0.35,
  });
  const retained = await call('get_episode', {episodeId: draft.id});
  if (!Array.isArray(retained.deliveries)) throw new Error('Deployment lacks durable review deliveries');
  if (retained.status !== 'draft' || retained.lines.length !== 2) throw new Error('Unexpected sample draft state');
  const statusResponse = await fetch(new URL('/v1/status', origin), {headers: {Authorization: `Bearer ${token}`}});
  const status = await statusResponse.json();
  console.log(
    JSON.stringify(
      {
        origin,
        tools,
        episodeId: retained.id,
        status: retained.status,
        turns: retained.lines.length,
        reservation: retained.reserved,
        issues: retained.issues,
        connected: status.connected,
        reservedAcrossJobs: status.reserved,
        paidJobs: status.jobs.length,
      },
      null,
      2,
    ),
  );
} finally {
  await client.close();
}
