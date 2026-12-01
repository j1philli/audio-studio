import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const origin = process.argv[2] || 'http://127.0.0.1:4318';
const token = await Bun.file('.runtime/pairing-token').text();
const client = new Client({name: 'milestone-smoke', version: '0.1.0'});
try {
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: {headers: {Authorization: `Bearer ${token.trim()}`}},
    }),
  );
  const tools = await client.listTools();
  const status = await client.callTool({name: 'trial_status', arguments: {}});
  console.log(JSON.stringify({origin, tools: tools.tools.map(t => t.name), status}, null, 2));
} finally {
  await client.close();
}
