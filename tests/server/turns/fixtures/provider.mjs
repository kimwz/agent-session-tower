// A made-up provider that does what each line it is given says, and nothing by itself: no test waits for its time.
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';

let rest = '', stay = false;
const say = value => process.stdout.write(`${JSON.stringify(value)}\n`);
process.on('SIGTERM', () => { say({ term: true }); if (!stay) process.exit(0); });
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  rest += chunk;
  for (let end; (end = rest.indexOf('\n')) >= 0;) {
    const line = JSON.parse(rest.slice(0, end));
    rest = rest.slice(end + 1);
    say({ took: line.id });
    for (let i = 1; i <= (line.lines ?? 0); i++) say({ n: i });
    if (line.stderr) process.stderr.write(line.stderr);
    // Neither the end of its input nor SIGTERM ends it any more.
    if (line.stay) { stay = true; setInterval(() => {}, 1_000_000); }
    // It reads no more, or closes its end too, which Node by itself leaves open.
    if (line.deaf) { process.stdin.destroy(); if (line.deaf === 'closed') closeSync(0); say({ deaf: true }); }
    // One of its own that does not mind SIGTERM: in its group with nothing of its output, or apart from it and holding it.
    if (line.child) {
      const apart = line.child === 'apart', output = apart ? 'inherit' : 'ignore';
      const own = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000_000); process.send('up')"], { detached: apart, stdio: ['ignore', output, output, 'ipc'] });
      own.once('message', () => { own.disconnect(); say({ child: own.pid }); });
    }
    if (line.exit !== undefined) process.exit(line.exit);
  }
});
process.stdin.on('end', () => { say({ ended: true }); process.exitCode = 7; });
say({ ready: true });
