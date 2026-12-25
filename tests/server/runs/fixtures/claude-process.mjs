// A made-up Claude Code: a real process that tells the test what reaches it and does only what the test says, so no test
// waits for its time. It ends with the test, whose socket it is connected to.
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const test = connect(process.env.FIXTURE_CLAUDE);
let stubborn = false;
const tell = (value, then) => test.write(`${JSON.stringify(value)}\n`, then);
test.on('close', () => process.exit(0));
tell({ pid: process.pid, args: process.argv.slice(2) });
process.on('SIGTERM', () => { if (!stubborn) process.exit(143); });
createInterface({ input: process.stdin }).on('error', () => {}).on('line', line => tell({ line: JSON.parse(line) })).on('close', () => tell({ ended: true }));
createInterface({ input: test }).on('line', text => {
  const say = JSON.parse(text);
  // Neither the end of its input nor SIGTERM ends it any more; the end of its input never does by itself.
  if (say.stubborn) { stubborn = true; tell({ stubborn }); }
  // It reads no more, so the pipe fills; or it closes its end (Node by itself leaves that open).
  if (say.busy) { process.stdin.pause(); tell({ busy: true }); }
  if (say.deaf) { process.stdin.destroy(); closeSync(0); tell({ deaf: true }); }
  // A server it started, apart from it, that holds its output open.
  if (say.server) {
    const server = spawn(process.execPath, ['-e', "setInterval(() => {}, 1_000_000); process.send('up')"], { detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    server.once('message', () => { server.disconnect(); server.unref(); tell({ server: server.pid }); });
  }
  if (say.out !== undefined || say.exit !== undefined) process.stdout.write(say.out ?? '', () => { if (say.exit !== undefined) process.exit(say.exit); });
});
