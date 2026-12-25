/** A made-up execution worker: starts the turn host as this build does, gives it one turn, says so, and never lets go by itself. */
import { TurnHostClient } from '../../../../server/turns/client.js';

const [,, stateDir, provider] = process.argv as [string, string, string, string];
const client = new TurnHostClient({ stateDir, instance: 'launched it' });
const { toolPort } = await client.open();
const { pid } = await client.start('run', { command: process.execPath, args: [provider], env: { PATH: process.env.PATH }, cwd: stateDir, meta: { run: 'run' } });
await client.record('run', { seen: 0, key: 'prompt', step: [{ in: JSON.stringify({ id: 'prompt', lines: 3 }) }] });
process.stdout.write(`${JSON.stringify({ toolPort, pid })}\n`);
setInterval(() => {}, 1_000_000);
