// A stand-in for the service's audio routes, for tools/test_downloads.sh. Prints its port, then serves:
// /v1/sync/audio/HASH/parts/N  N bytes of (N % 251), after 150 ms; part 7 is 500, part 8 redirects,
// part 9 is 5 MiB, part 10 drops its first connection, part 12 trickles 1012 bytes over 7 s, part 13
// sends 10 bytes then stalls, parts 20-29 always drop; /v1/audio/ID  1000 bytes.
// /stats: most in flight, and how many requests the always-dropping parts had.
let inFlight = 0,
  most = 0,
  drops = 0,
  dropped = false;
const drop = (length: number) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(10));
        c.error(new Error('drop'));
      },
    }),
    {headers: {'Content-Length': String(length)}},
  );
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req, srv) {
    const path = new URL(req.url).pathname;
    if (path === '/stats') return Response.json({most, drops});
    if (req.headers.get('authorization') !== 'Bearer test-only') return new Response('no', {status: 401});
    inFlight++;
    most = Math.max(most, inFlight);
    try {
      await new Promise(r => setTimeout(r, 150));
      const part = /^\/v1\/sync\/audio\/[a-f0-9]{64}\/parts\/(\d+)$/.exec(path);
      if (part) {
        const n = Number(part[1]);
        if (n === 7) return new Response('busy', {status: 500});
        if (n === 8) return Response.redirect('http://127.0.0.1:' + srv.port + '/elsewhere', 302);
        if (n === 9) return new Response(new Uint8Array(5 * 1024 * 1024));
        if (n === 10 && !dropped) {
          dropped = true;
          return drop(1010);
        }
        if (n >= 20 && n <= 29) {
          drops++;
          return drop(1000 + n);
        }
        if (n === 12 || n === 13) {
          const body = new Uint8Array(1000 + n).fill(n % 251);
          return new Response(
            new ReadableStream({
              async start(c) {
                for (let at = 0; at < body.length; at += 150) {
                  c.enqueue(body.subarray(at, at + 150));
                  // 12: a piece a second (slow, never stalled); 13: one piece, then nothing for 30 s.
                  await new Promise(r => setTimeout(r, n === 12 ? 1000 : 30000));
                }
                c.close();
              },
            }),
            {headers: {'Content-Length': String(body.length)}},
          );
        }
        return new Response(new Uint8Array(1000 + n).fill(n % 251));
      }
      if (/^\/v1\/audio\/[a-f0-9-]{36}$/.test(path)) return new Response(new Uint8Array(1000).fill(1));
      return new Response('missing', {status: 404});
    } finally {
      inFlight--;
    }
  },
});
console.log(server.port);
