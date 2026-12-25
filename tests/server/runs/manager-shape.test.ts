import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { parse, root, sourceFiles } from '../../helpers/source-scan.js';

/**
 * The run manager and its parts keep the run lifecycle only. Provider protocol, state file formats, credential plumbing
 * and permission logic each have their own module (see server/runs/*-turn.ts, run-history.ts, turn-env.ts,
 * permission-continuation.ts); this keeps them from drifting back.
 */
const PARTS = ['manager', 'run-view', 'admission', 'queue', 'launch-gate', 'live-turns', 'inserts', 'outcomes', 'retention-gate'];
const FORBIDDEN_CALLS = ['spawn', 'mkdtemp', 'writePrivateJson', 'readPrivateJson', 'towerInstructionsBlock', 'privateMcpConfig', 'turnEnv', 'JSON.parse'];
const FORBIDDEN_CONSTRUCTIONS = ['ClaudeControl', 'ReplyLog', 'BackgroundTaskTracker', 'WakeupTracker'];
const FORBIDDEN_NAMES = ['CALLER_CAPABILITY_ENV'];

/** What the manager calls, constructs and names that belongs elsewhere, as `kind name` lines. */
export function misplaced(path: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && FORBIDDEN_CALLS.includes(node.expression.getText())) found.push(`call ${node.expression.getText()}`);
    if (ts.isNewExpression(node) && FORBIDDEN_CONSTRUCTIONS.includes(node.expression.getText())) found.push(`new ${node.expression.getText()}`);
    if (ts.isIdentifier(node) && FORBIDDEN_NAMES.includes(node.text)) found.push(`name ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(parse(path, text));
  return found;
}

test('the run manager and its parts keep the run lifecycle only', async () => {
  for (const part of PARTS) {
    const path = `server/runs/${part}.ts`;
    assert.deepEqual(misplaced(path, await readFile(join(root, path), 'utf8')), [], path);
  }
});

/** Whether `node` calls `name`: a function, or a method by the end of its path. */
const calls = (node: ts.Node, name: string): node is ts.CallExpression => ts.isCallExpression(node) && (node.expression.getText() === name || node.expression.getText().endsWith(`.${name}`));

/** The steps of a run's life that only one module takes, by the calls that take them. */
const STEPS: Record<string, readonly string[]> = {
  // A request becomes a run and, with it, a conversation.
  'server/runs/admission.ts': ['registry.add', 'registry.markUntrusted', 'history.linkTrigger'],
  // A conversation is reserved, and a turn registered and started.
  'server/runs/queue.ts': ['preparing.add', 'live.add', 'prepared.open', 'prepared.start'],
  // A kept process goes on under another run.
  'server/runs/inserts.ts': ['live.handOver', 'live.giveBack'],
  // A turn is over.
  'server/runs/outcomes.ts': ['live.remove', 'live.ended', 'table.settled.add'],
};

test('each step of a run\'s life is taken in one module', async () => {
  const texts = await sourceFiles(['server/runs']);
  for (const [owner, steps] of Object.entries(STEPS)) for (const step of steps) {
    const takers = [...texts].filter(([path, text]) => {
      let taken = false;
      const visit = (node: ts.Node): void => { taken ||= calls(node, step); ts.forEachChild(node, visit); };
      visit(parse(path, text));
      return taken;
    }).map(([path]) => path);
    assert.deepEqual(takers, [owner], step);
  }
});

test('the shape check finds calls, constructions and names, never text in strings or comments', () => {
  const text = `
spawn(file); JSON.parse(line); new ClaudeControl({}); env[CALLER_CAPABILITY_ENV] = '';
// spawn(file) new ReplyLog(run)
const note = 'writePrivateJson(path)';
other.spawn(file); new Map();
`;
  assert.deepEqual(misplaced('fixture.ts', text), ['call spawn', 'call JSON.parse', 'new ClaudeControl', 'name CALLER_CAPABILITY_ENV']);
});

/**
 * What waits between the first of `looks` and `act` in the function that does both, or that nothing looked. An `await`
 * in a branch that leaves the function, or the loop's turn, waits for no start, and one in a loop that then looks again
 * is no wait after the look. The act itself may be awaited.
 */
export function waitsBetween(path: string, text: string, looks: readonly string[], act: string): string[] {
  const found: string[] = [];
  const within = (scope: ts.Node, seen: (node: ts.Node) => void): void => { const visit = (node: ts.Node): void => { seen(node); if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit); }; ts.forEachChild(scope, visit); };
  const harmless = (node: ts.Node, scope: ts.Node): boolean => {
    for (let at = node.parent, from = node; at !== scope; from = at, at = at.parent) {
      if (ts.isWhileStatement(at) && from === at.statement && looksIn(at.expression)) return true;
      const last = ts.isBlock(at) && !ts.isFunctionLike(at.parent) ? at.statements.at(-1) : undefined;
      if (last && (ts.isReturnStatement(last) || ts.isThrowStatement(last) || ts.isContinueStatement(last))) return true;
    }
    return false;
  };
  const looksIn = (condition: ts.Expression): boolean => { let found = false; const visit = (node: ts.Node): void => { found ||= looks.some(look => calls(node, look)); ts.forEachChild(node, visit); }; visit(condition); return found; };
  const check = (done: ts.CallExpression): void => {
    let scope: ts.Node = done; while (!ts.isFunctionLike(scope)) scope = scope.parent;
    let from = Infinity;
    within(scope, node => { if (looks.some(look => calls(node, look)) && node.end < done.getStart()) from = Math.min(from, node.getStart()); });
    if (from === Infinity) found.push(`no look before ${done.getText()}`);
    within(scope, node => { if (ts.isAwaitExpression(node) && node.getStart() > from && node.end < done.getStart() && !harmless(node, scope)) found.push(node.getText()); });
  };
  const visit = (node: ts.Node): void => { if (calls(node, act)) check(node); ts.forEachChild(node, visit); };
  visit(parse(path, text));
  return found;
}

test('nothing waits between the last look at a run and what relies on it', async () => {
  const between = async (file: string, looks: string[], act: string) => waitsBetween(file, await readFile(join(root, 'server', 'runs', file), 'utf8'), looks, act);
  // The conversation is reserved in the step that found it free, no update under way and its CLI not held.
  assert.deepEqual(await between('queue.ts', ['occupies'], 'preparing.add'), []);
  // The turn is registered and started in the step that found that it may still start.
  for (const act of ['live.add', 'prepared.start']) assert.deepEqual(await between('queue.ts', ['writtenElsewhere', 'refused'], act), []);
  // A request is registered in the step that found its conversation not being moved, and that it may still be admitted.
  for (const look of ['shut', 'validate']) assert.deepEqual(await between('admission.ts', [look], 'table.add'), []);
});

test('the check for waits finds them, but not in a branch that leaves', () => {
  const text = `
async function start() {
  await prepare();
  try { if (gate.refused(run)) { await dispose(); return; } } catch (error) { await dispose(); throw error; }
  await tell(run);
  if (slow) { await more(); }
  live.add(run);
  await prepared.start();
}
const other = async () => { live.add(run); };
`;
  assert.deepEqual(waitsBetween('fixture.ts', text, ['refused'], 'live.add'), ['await tell(run)', 'await more()', 'no look before live.add(run)']);
  assert.deepEqual(waitsBetween('fixture.ts', text, ['refused'], 'prepared.start'), ['await tell(run)', 'await more()']);
  const loops = `
async function add() {
  while (gate.shut(id)) await gate.enter(id);
  while (await more()) await tell(run);
  table.add(run);
}
`;
  assert.deepEqual(waitsBetween('fixture.ts', loops, ['shut'], 'table.add'), ['await more()', 'await tell(run)']);
});
