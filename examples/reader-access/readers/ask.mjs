// Runs inside the container (`docker exec`): one command for the test provider, and its answer.
//   node /readers/ask.mjs '{"command":"open","role":"member"}'
import net from 'node:net';

import { SOCKET } from './shared.mjs';

const connection = net.connect(SOCKET, () => connection.write(process.argv[2]));
connection.pipe(process.stdout);
connection.on('error', (error) => {
  console.error(`The test provider does not answer: ${error.message}`);
  process.exitCode = 1;
});
