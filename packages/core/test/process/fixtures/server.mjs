// A dev server stand-in: listens on an ephemeral port and announces it like Vite does.
import { createServer } from 'node:http';

const server = createServer((request, response) => {
  response.writeHead(request.url === '/broken' ? 500 : 200, { 'content-type': 'text/plain' });
  response.end('ok');
});
server.listen(Number(process.env.FIXTURE_PORT ?? 0), () => {
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  console.log(`env BROWSER=${process.env.BROWSER} FORCE_COLOR=${process.env.FORCE_COLOR}`);
  console.log(`env NODE_OPTIONS=${process.env.NODE_OPTIONS ?? ''}`);
  console.log('token=SECRET-VALUE');
  console.log(`  Local:   http://localhost:${port}/`);
});
