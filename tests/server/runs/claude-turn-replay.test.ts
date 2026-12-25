import assert from 'node:assert/strict';
import test from 'node:test';
import { Replay, type Case, type On } from './fixtures/claude-replay.js';
import { CASES, PHASES } from './fixtures/claude-turns.js';

/**
 * What a Claude turn does with every order of events that broke it once, and with some that may still.
 *
 * A case (`fixtures/claude-turns.ts`) is a list of steps, all plain data. `on` is one thing that happens to the turn:
 * lines Claude writes, time passing until its timers run out, a save that succeeds, fails or gets no answer, the owner
 * sending, inserting, answering or stopping, Tower inserting a message or words of its own, the process ending. `then` is
 * everything that changed outside because of it: what Tower wrote to Claude, its input closing, signals, when each timer
 * runs out now, the save that waits, and each run's status, error, output, wait, requests and insertion. What `then` does
 * not name did not change, so nothing extra happens unseen. `fixtures/claude-replay.ts` plays a list against the real run
 * manager and the real Claude turn with a made-up process, clock and storage; it is the only part that knows how the turn
 * is built.
 *
 * The lists record what the code does today. A `note` that begins with "Suspicious" marks behaviour that looks wrong and
 * is kept until it is decided on: whoever changes it changes the expectation with it. One that begins with "Was" says
 * what happened before such a change (2026-12-25), so an old conversation's end can still be explained.
 */
const play = (name: string, steps: Case['steps']): void => {
  test(name, async t => {
    const replay = await Replay.open(t);
    for (const [index, { on, then = {} }] of steps.entries()) assert.deepEqual({ step: index + 1, on, then: await replay.step(on) }, { step: index + 1, on, then });
  });
};

for (const { name, from, steps } of CASES) play(from ? `${name} (${from})` : name, steps);

for (const { name, steps, stop, stopped, gone, exits, crashes } of PHASES) {
  const end = (on: On, then: Case['steps'][number]['then']) => ({ on, then });
  play(`${name}: the owner stops it`, [...steps, end({ stop }, stopped), end({ exit: 'SIGTERM' }, gone)]);
  play(`${name}: Claude exits`, [...steps, end({ exit: 0 }, exits)]);
  play(`${name}: Claude crashes`, [...steps, end({ exit: 1 }, crashes)]);
}
