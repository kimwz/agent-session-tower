// The real execution worker, started once the test lets it: until then nobody serves, for as long as the test wants. What
// it reports reaches the test, as nobody else keeps it, and it ends with the test, whose socket it is connected to.
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const test = connect(process.env.FIXTURE_WORKERS);
const tell = value => test.write(`${JSON.stringify(value)}\n`);
test.on('close', () => process.exit(1));
tell({ pid: process.pid });
createInterface({ input: test }).once('line', answer => {
  if (answer !== 'start') process.exit(1);
  test.unref();
  process.stderr.write = text => { tell({ said: String(text) }); return true; };
  void import('../../../../server/index.ts');
});
