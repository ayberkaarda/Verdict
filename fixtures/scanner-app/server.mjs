import { createServer } from 'node:http';

// The scanner reads the source samples independently of the HTTP server.
const pages = new Map([
  ['/', ['Scanner fixture', 'A small site for the source and response-header scanner.', '/about', 'About']],
  ['/about', ['About the fixture', 'The source samples are available to the workspace scanner.', '/', 'Home']],
]);

createServer((request, response) => {
  const pathname = request.url?.split('?')[0];
  const page = pages.get(pathname);
  if (page === undefined) {
    response.writeHead(404).end();
    return;
  }
  const [title, body, href, label] = page;
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>${title}</title></head>
  <body><main><h1>${title}</h1><p>${body}</p><a href="${href}">${label}</a></main></body>
</html>`);
}).listen(Number(process.env.PORT ?? 3300), '127.0.0.1');
