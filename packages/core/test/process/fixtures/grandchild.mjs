// Listens on 127.0.0.1 and writes `<pid> <port>` to the given file.
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

const [infoFile] = process.argv.slice(2);
const server = createServer((socket) => socket.end());
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  writeFileSync(infoFile, `${process.pid} ${address.port}`);
});
setInterval(() => undefined, 1000);
