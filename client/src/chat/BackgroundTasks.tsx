import { useLayoutEffect, useRef, useState } from 'react';
import { Bot, Eye, Layers, LoaderCircle, MessageSquare, RefreshCw, ScrollText, Square, SquareTerminal } from 'lucide-react';
import type { BackgroundTask, TaskOutput } from '../../../shared/types';
import { sendAction, useChange } from '../common/change';
import { absoluteTime, clockTime } from '../common/lib';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';

/** Finds the conversation of the agent a task is, if this page has it, and opens it. */
export type OpenAgent = (taskId: string) => (() => void) | undefined;
interface Controls { runId: string; token: string; disabled: boolean; openAgent?: OpenAgent; onSnapshotRefresh: () => void }

const KINDS = { command: SquareTerminal, monitor: Eye, agent: Bot, other: Layers };
const kindLabel = (kind: BackgroundTask['kind']) => kind === 'agent' ? t('에이전트') : kind === 'monitor' ? t('모니터') : kind === 'command' ? t('명령') : t('기타 작업');
/** Colors and cursor moves mean something only in a terminal. */
const plain = (output: string) => output.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g, '');

/** What runs in the background of a Claude turn, each to be read and stopped by itself, and how many `more` are not listed. */
export function BackgroundTasks({ tasks, more = 0, ...controls }: Controls & { tasks: readonly BackgroundTask[]; more?: number }) {
  useI18n();
  return <ul className="background-tasks" aria-label={t('백그라운드 작업')}>
    {tasks.map(task => <TaskRow key={task.id} task={task} {...controls} />)}
    {more > 0 && <li className="background-tasks-more">{t('외 {0}개', { 0: more })}</li>}
  </ul>;
}

function TaskRow({ task, runId, token, disabled, openAgent, onSnapshotRefresh }: Controls & { task: BackgroundTask }) {
  // Held only while it is open: the log is read when asked for and kept nowhere.
  const [log, setLog] = useState<TaskOutput>();
  const { busy, error, run } = useChange(task.id);
  const Icon = KINDS[task.kind], open = task.kind === 'agent' ? openAgent?.(task.id) : undefined;
  const read = () => run(async () => { setLog((await sendAction('runs.taskOutput', runId, token, {}, task.id)).log); }, '', 'log');
  const stop = async () => { await run(() => sendAction('runs.stopTask', runId, token, {}, task.id), '', 'stop'); onSnapshotRefresh(); };
  const icon = (what: string, Shown: typeof Square, size = 11) => busy === what ? <LoaderCircle className="spin" size={size} aria-hidden="true" /> : <Shown size={size} aria-hidden="true" />;
  return <li>
    <div className="background-task-line">
      <Icon size={12} aria-hidden="true" />
      <span className="background-task-name" title={task.label}>{task.label}</span>
      <small title={absoluteTime(task.startedAt)}>{kindLabel(task.kind)} · {clockTime(task.startedAt)}</small>
      <div className="run-control-actions">
        {open && <button type="button" onClick={open}><MessageSquare size={11} aria-hidden="true" />{t('대화 열기')}</button>}
        {(task.kind === 'command' || task.kind === 'monitor') && <button type="button" aria-expanded={!!log} disabled={disabled || !!busy} onClick={() => { if (log) setLog(undefined); else void read(); }}>{icon('log', ScrollText)}{t('로그')}</button>}
        <button type="button" aria-label={t('{0} 중지', { 0: task.label })} disabled={disabled || !!busy} onClick={() => { void stop(); }}>{icon('stop', Square, 10)}{busy === 'stop' ? t('중지 중…') : t('중지')}</button>
      </div>
    </div>
    {error && <p className="run-control-error" role="alert">{translateMessage(error)}</p>}
    {log && <TaskLog log={log} disabled={disabled || !!busy} onRefresh={() => { void read(); }} />}
  </li>;
}

function TaskLog({ log, disabled, onRefresh }: { log: TaskOutput; disabled: boolean; onRefresh: () => void }) {
  const text = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => { if (text.current) text.current.scrollTop = text.current.scrollHeight; }, [log]);
  return <div className="background-task-log">
    {/* It scrolls, so a keyboard has to reach it. */}
    <pre ref={text} tabIndex={0} aria-label={t('작업 로그')}>{plain(log.output) || t('아직 출력이 없습니다.')}</pre>
    <div className="run-control-actions">{log.truncated && <small>{t('마지막 부분만 표시')}</small>}<button type="button" disabled={disabled} onClick={onRefresh}><RefreshCw size={11} aria-hidden="true" />{t('새로고침')}</button></div>
  </div>;
}
