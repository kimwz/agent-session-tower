import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { ClaudeTurn } from '../../../server/runs/claude-turn.js';
import { foldTurn } from '../../../server/runs/fold-turn.js';
import { addOutput } from '../../../server/runs/run-records.js';
import type { TurnExit, TurnHost } from '../../../server/runs/turn-host.js';
import { asHandled, type JournalEntry, type Step } from '../../../server/turns/journal.js';
import type { Run } from '../../../shared/types.js';
import { runsOf } from './fixtures/recorded-turn.js';

/**
 * Journals of made-up turns, as the first release that had such turns in a turn host wrote them. A release goes on with the turns an older
 * one began, so it reads these as they are: add one when the format grows, and never change those that are there.
 */
const FOLDER = new URL('../../fixtures/turn-journals/', import.meta.url);

/** What the runs come to when a worker takes the turn over after its last step, what each still asks the owner, and what it still sends to its process. */
const SAMPLES: Record<string, { runs: [status: string, output: string, ...asks: string[]][]; messages: (string | undefined)[]; told: unknown[]; sent: unknown[] }> = {
  // A tool asked for and allowed, a message with a picture put in, a subagent waited for, and the end.
  'whole-turn.jsonl': { runs: [['running', 'Looking.\n\nBoth begun.\n\n\n[Tower] Waiting for 1 background task before this turn ends.\nReviewed.\n\n']], messages: ['taken'], told: [{ code: 0, answered: true }], sent: [] },
  // A process kept for a development server, which has the next run by now and works on it.
  'kept-process.jsonl': { runs: [['completed', '[Bash]\nIt runs.\n\n\n[Tower] Turn finished; 1 background task keeps running in this conversation\'s Claude process.\n'], ['running', 'It is there.\n\n']], messages: ['taken'], told: ['answered'], sent: [] },
  // A message that did not reach Claude, which ended without an answer.
  'lost-message.jsonl': { runs: [['running', '']], messages: ['rejected'], told: [{ code: 1, answered: false }], sent: [] },
  // Codex: a command allowed, a private question answered, a message put in, a refusal retried, its goal's next turn, and the end.
  'codex-whole-turn.jsonl': { runs: [['running', 'Looking.\n\nNext.\n\n']], messages: ['taken'], told: [{ status: 'completed', finishedAt: '2026-09-16T00:00:30.000Z' }], sent: [] },
  // Codex: a command that waits for the owner, and a message that Codex refused.
  'codex-open-turn.jsonl': { runs: [['running', 'Looking.\n\nMeanwhile.\n\n', 'Codex command']], messages: ['rejected'], told: [], sent: [] },
};

test('every sample is looked at', () => assert.deepEqual(readdirSync(FOLDER).sort(), Object.keys(SAMPLES).sort()));

for (const [name, expected] of Object.entries(SAMPLES)) test(`this build goes on with ${name}`, async () => {
  const journal = readFileSync(new URL(name, FOLDER), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as JournalEntry);
  const seen = journal.flatMap(entry => 'step' in entry ? [entry.seen] : []), entries = asHandled(journal, seen);
  const turn = (await foldTurn(entries, seen.length, {}))!;
  // A Codex turn has one run, which its journal begins with.
  const runs = turn instanceof ClaudeTurn ? runsOf(turn) : [(journal[0] as unknown as { step: [{ note: { options: { turn: { run: Run } } } }] }).step[0].note.options.turn.run];
  const told: unknown[] = [], sent: Step[] = [], rows = new Map(runs.map(run => [run.id, structuredClone(run)]));
  const host = { append: addOutput, changed: () => {}, notifyOutput: () => {}, runSaved: async () => {}, registry: { confirm: () => {} }, goalMayContinue: () => true,
    answered: () => told.push('answered'), exited: (exit: TurnExit) => told.push(exit.kind === 'claude' ? { code: exit.summary.code, answered: exit.summary.sawCompletion } : exit.kind === 'codex' ? exit.result : exit.kind) } as unknown as TurnHost;
  turn.goOn(host, () => ({ start: async () => assert.fail('It runs already.'), step: step => { sent.push(step); } }), id => rows.get(id) as Run);
  for await (const entry of entries) turn.take(entry);
  const messages = await Promise.all([...turn.deliveries.values()].map(delivery => delivery.then(() => 'taken', (error: { disposition?: string }) => error.disposition)));
  assert.deepEqual({ runs: [...rows.values()].map(({ status, output, approvals = [] }) => [status, output, ...approvals.map(({ toolName }) => toolName)]), messages, told, sent }, expected);
  // Its timers end with it.
  if (turn instanceof ClaudeTurn) turn.replaced();
});
