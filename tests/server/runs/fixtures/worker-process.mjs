// The real execution worker, started once the test lets it: until then nobody serves, for as long as the test wants. What
// it reports reaches the test, as nobody else keeps it, and it ends with the test, whose socket it is connected to.
import { connect } from 'node:net';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const test = connect(process.env.FIXTURE_WORKERS);
const tell = value => test.write(`${JSON.stringify(value)}\n`);
test.on('close', () => process.exit(1));
tell({ pid: process.pid });
createInterface({ input: test }).once('line', async answer => {
  if (answer !== 'start') process.exit(1);
  test.unref();
  process.stderr.write = text => { tell({ said: String(text) }); return true; };
  const { TurnHostClient } = await import('../../../../server/turns/client.ts'), { start } = TurnHostClient.prototype;
  // As from a host that starts nothing more: what is started in such a folder runs in this worker, and ends with it.
  TurnHostClient.prototype.start = function (id, spec) {
    return basename(spec.cwd) === 'no-host' ? Promise.reject(Object.assign(new Error('Not here.'), { disposition: 'not-admitted' })) : start.call(this, id, spec);
  };
  await import('../../../../server/index.ts');
});
