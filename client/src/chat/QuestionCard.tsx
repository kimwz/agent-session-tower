import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Check, LoaderCircle } from 'lucide-react';
import type { AgentQuestion, ChatMessage, Run } from '../../../shared/types';
import { questionId } from '../../../shared/questions';
import { translate as t, useI18n } from '../i18n/i18n';
import { absoluteTime } from '../common/lib';
import { Markdown } from './Markdown';
import { questionStates, sendAnswer, sendingAnswers, subscribeSending, type QuestionState } from './chat-questions';

interface Answering { states: ReadonlyMap<string, QuestionState>; answer?: (id: string, question: AgentQuestion, answer: string) => void }
/** Where nothing provides it, questions are shown and cannot be answered. */
const AnsweringContext = createContext<Answering>({ states: new Map() });
const MAX_ANSWER_CHARS = 2000;

/** Lets the question cards of one conversation be answered; `key` it by that conversation. `delivered`: the runs whose message the history shows. */
export function QuestionAnswers({ sessionId, token, disabled, messages, runs, delivered, onError, onSent, children }: { sessionId: string; token: string; disabled: boolean;
  messages: readonly ChatMessage[]; runs: readonly Run[]; delivered: ReadonlySet<string>; onError: (error: string) => void; onSent: () => void; children: ReactNode }) {
  const sending = useSyncExternalStore(subscribeSending, sendingAnswers, sendingAnswers);
  // Only for the moment until the run list has the answer's run: from then on it and the history tell, as in any other browser.
  const [sent, setSent] = useState<Readonly<Record<string, string>>>({});
  useEffect(() => setSent(sent => {
    const missing = Object.entries(sent).filter(([, id]) => !runs.some(run => run.id === id));
    return missing.length < Object.keys(sent).length ? Object.fromEntries(missing) : sent;
  }), [runs]);
  const states = useMemo(() => questionStates(sessionId, messages, runs, delivered, sending, sent), [sessionId, messages, runs, delivered, sending, sent]);
  const answer = useCallback((id: string, question: AgentQuestion, text: string) => {
    onError('');
    void sendAnswer(sessionId, id, question, text, token, run => setSent(sent => ({ ...sent, [id]: run }))).then(onSent, error => onError(error instanceof Error ? error.message : t('요청을 보내지 못했습니다.')));
  }, [sessionId, token, onError, onSent]);
  const value = useMemo(() => ({ states, ...(disabled ? {} : { answer }) }), [states, disabled, answer]);
  return <AnsweringContext.Provider value={value}>{children}</AnsweringContext.Provider>;
}

function Question({ id, question }: { id: string; question: AgentQuestion }) {
  const { states, answer } = useContext(AnsweringContext);
  const [text, setText] = useState('');
  const [writing, setWriting] = useState(false);
  const state = states.get(id), options = question.options ?? [];
  const locked = !!state || !answer;
  const chosen = (option: string) => state?.answer === option;
  const written = text.trim();
  return <section className={`agent-question ${state ? 'answered' : ''}`} aria-busy={!!state?.sending}>
    <div className="agent-question-title"><Markdown lineBreaks>{question.title}</Markdown></div>
    {options.length > 0 && <div className="agent-question-options" role="group" aria-label={question.title}>
      {options.map(option => <button key={option} type="button" className={`agent-question-button ${chosen(option) ? 'chosen' : ''}`} aria-pressed={chosen(option)} disabled={locked} onClick={() => answer?.(id, question, option)}>{chosen(option) && <Check size={14} aria-hidden="true" />}<span>{option}</span></button>)}
    </div>}
    {!locked && (writing || !options.length
      ? <form className="agent-question-reply" onSubmit={event => { event.preventDefault(); if (written) answer(id, question, written); }}>
        <input type="text" value={text} maxLength={MAX_ANSWER_CHARS} autoFocus={writing} autoComplete="off" aria-label={t('답변')} placeholder={t('답을 쓰세요')} onChange={event => setText(event.target.value)} />
        <button type="submit" className="agent-question-button" disabled={!written}>{t('보내기')}</button>
      </form>
      : <button type="button" className="agent-question-button agent-question-write" onClick={() => setWriting(true)}>{t('직접 입력')}</button>)}
    {state && <p className="agent-question-state" role="status">{state.sending ? <><LoaderCircle size={12} className="spin" aria-hidden="true" />{t('답을 보내는 중…')}</>
      : <><Check size={12} aria-hidden="true" />{state.answer === undefined || options.some(chosen) ? t('답을 보냈습니다.') : t('내 답: {0}', { 0: state.answer })}</>}</p>}
  </section>;
}

export const QuestionCard = memo(function QuestionCard({ message, questions, found = false }: { message: ChatMessage; questions: readonly AgentQuestion[]; found?: boolean }) {
  useI18n();
  return <article className={`chat-message assistant question-card${found ? ' found' : ''}`}>
    <div className="message-meta"><span>{t('에이전트의 질문')}</span><time dateTime={message.timestamp}>{absoluteTime(message.timestamp)}</time></div>
    {questions.map((question, index) => <Question key={index} id={questionId(message.id, index)} question={question} />)}
  </article>;
});
