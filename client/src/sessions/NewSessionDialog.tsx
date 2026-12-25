import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Folder, History, LoaderCircle, X } from 'lucide-react';
import type { Provider, ProviderHealth, Run, Session } from '../../../shared/types';
import { ProviderIcon } from '../common/Icons';
import { api, providerLabels } from '../common/lib';
import { dropDraft } from '../common/draft-storage';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { EffortPicker, ModelPicker, supportedEffort } from '../chat/ModelPicker';
import { hostProblem, type Host } from '../remote/hosts';
import { cachedPick, cachedPreset, useModelPreset } from '../models/model-settings';
import { localPart, nodeOf, nodePath, scopeRun, scopeSession, settleRequest } from '../remote/scope';
import { leftUnconfirmed } from '../remote/unconfirmed';
import { forgetStart, keepSession, keptSession, sameStart, sessionDraftKey, startOf, type SentSession, type SessionTarget } from './new-session-draft';

/** A request prepared elsewhere for the user to review and send. */
export interface SessionDraft {
  title: string;
  prompt: string;
}

interface NewSessionDialogProps {
  providers: ProviderHealth[];
  /** Every computer this page can start work on; without joined computers only this one. */
  hosts?: Host[];
  projects: Array<[string, string]>;
  /** The folder whose own button opened it; absent for the general button. */
  folder?: string;
  /** The folder the general button starts with. */
  initialCwd?: string;
  draft?: SessionDraft;
  token: string;
  connected: boolean;
  onClose: () => void;
  onCreated: (session: Session, run: Run) => void;
}

export function NewSessionDialog({ providers: localProviders, hosts = [], projects: allProjects, folder, initialCwd, draft, token, connected, onClose, onCreated }: NewSessionDialogProps) {
  useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef(false);
  // Text prepared elsewhere is that request's own; it neither shows nor replaces what the owner was writing here.
  const [key] = useState(() => draft ? undefined : sessionDraftKey(folder));
  const [kept] = useState(() => key ? keptSession(key) : undefined);
  const [restored, setRestored] = useState(!!kept);
  const [sent, setSent] = useState<SentSession | undefined>(kept?.sent);
  const [title, setTitle] = useState(draft?.title ?? kept?.session.title ?? '');
  const [prompt, setPrompt] = useState(draft?.prompt ?? kept?.session.prompt ?? '');
  const providersOn = (node: string | undefined) => node ? hosts.find(item => item.node === node)?.providers ?? [] : localProviders;
  /** What a computer's sessions start with: Settings › Models' "new chat" choice, once this page has read it, in `at` or its first project. */
  const freshTarget = (node: string | undefined, at = allProjects.find(([path]) => nodeOf(path) === node)?.[0]): SessionTarget => {
    const preset = cachedPreset(node, 'chat.new', providersOn(node));
    return { machine: node, provider: preset?.provider || providersOn(node).find(item => item.available)?.provider || 'claude', cwd: at ? localPart(at) : '', model: preset?.model, effort: preset?.effort };
  };
  // The computer comes from the folder the dialog was opened for; the folder is then that computer's own path.
  const openingTarget = () => freshTarget(nodeOf(folder || initialCwd), folder || initialCwd);
  const [target, setTarget] = useState<SessionTarget>(() => {
    if (!kept) return openingTarget();
    const { machine, provider, cwd, model, effort } = kept.session;
    return { machine, provider, cwd, model, effort };
  });
  const aim = (change: Partial<SessionTarget>) => setTarget(current => ({ ...current, ...change }));
  const { machine, provider, cwd, model, effort } = target;
  const session = { ...target, title, prompt };
  const host = hosts.find(item => item.node === machine);
  const providers = providersOn(machine);
  const projects = allProjects.filter(([path]) => nodeOf(path) === machine).map(([path, label]): [string, string] => [localPart(path), label]);
  // The owner's own choice here is never replaced by the settings.
  const touched = useRef(!!kept);
  const latePreset = useModelPreset(token, machine, 'chat.new', providers);
  useEffect(() => {
    if (!latePreset || touched.current) return;
    aim({ provider: latePreset.provider, model: latePreset.model, effort: latePreset.effort });
  }, [latePreset?.provider, latePreset?.model, latePreset?.effort]);
  const keep = (starting: SentSession | undefined) => { if (key) keepSession(key, session, starting); };
  useEffect(() => {
    keep(sent);
    if (!title.trim() && !prompt.trim()) { setRestored(false); forgetStart(sent); setSent(undefined); }
  }, [title, prompt, target, sent]);
  const startOver = () => { setTitle(''); setPrompt(''); touched.current = false; setTarget(openingTarget()); setFolderError(''); setError(''); promptInput.current?.focus(); };
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [folderError, setFolderError] = useState('');
  const providerAvailable = providers.some(item => item.provider === provider && item.available);
  const providerHealth = providers.find(item => item.provider === provider);
  const unavailable = !connected || !token || !providerAvailable || (machine !== undefined && !host?.canWork);
  const chooseMachine = (next: string | undefined) => { touched.current = false; setTarget(freshTarget(next)); setFolderError(''); setError(''); };
  const uniqueProjects = [...new Map(projects).entries()];

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = dialog.current;
    element?.showModal();
    if (folderInput.current?.value.trim()) promptInput.current?.focus();
    else folderInput.current?.focus();
    return () => {
      element?.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || unavailable || !prompt.trim() || !cwd.trim()) return;
    // `~` means this computer's home; another computer's folder is given in full.
    if (machine ? !cwd.trim().startsWith('/') : !/^(\/|~(\/|$))/.test(cwd.trim())) {
      setFolderError(t("/로 시작하는 전체 폴더 경로를 입력해 주세요."));
      folderInput.current?.focus();
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    setError('');
    setFolderError('');
    dialog.current?.focus();
    try {
      const start = startOf(session, sent, { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token });
      keep(start.sent);
      const result = await api<{ session: Session; run: Run }>(nodePath(machine, '/api/sessions'), { method: 'POST', headers: start.headers, body: start.body }).catch(error => {
        settleRequest(machine, start.key, error);
        const open = leftUnconfirmed(error, start.sent, sent);
        setSent(open); keep(open);
        throw error;
      });
      settleRequest(machine, start.key);
      forgetStart(sent);
      if (key) dropDraft(key);
      onCreated(machine ? scopeSession(machine, result.session) : result.session, machine ? scopeRun(machine, result.run) : result.run);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && !(cause instanceof TypeError) ? cause.message : t("연결을 확인하지 못했습니다. 그래프에서 새 세션이 시작되었는지 확인해 주세요."));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  const connectionMessage = !connected ? t("다시 연결되면 세션을 시작할 수 있습니다.")
    : !token ? t("연결을 확인하고 있습니다.")
      : machine !== undefined && host && hostProblem(host) ? hostProblem(host)!
      : !providerAvailable ? t("{0}를 현재 사용할 수 없습니다.", { 0: providerLabels[provider] }) : '';

  return createPortal(<dialog
    ref={dialog}
    className="new-session-dialog"
    aria-labelledby={`${id}-heading`}
    aria-describedby={`${id}-description`}
    tabIndex={-1}
    onCancel={event => { event.preventDefault(); if (!inFlight.current) onClose(); }}
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || inFlight.current) event.preventDefault();
      }
    }}
    onClick={event => {
      if (event.target !== event.currentTarget || inFlight.current) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}
  >
    <form className="new-session-form" onSubmit={event => { void submit(event); }} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        if (event.key === 'Enter') event.preventDefault();
        return;
      }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        event.currentTarget.requestSubmit();
      }
    }} aria-busy={submitting}>
      <header className="new-session-heading">
        <div>
          <h2 id={`${id}-heading`}>{t("새 세션")}</h2>
          <p id={`${id}-description`}>{t("폴더와 첫 요청을 정하면 바로 작업을 시작합니다.")}</p>
        </div>
        <button type="button" className="icon-button" aria-label={t("새 세션 창 닫기")} disabled={submitting} onClick={onClose}><X size={19} /></button>
      </header>

      {restored && <div className="restored-draft" role="status"><History size={15} aria-hidden="true" />
        <div><p>{!sameStart(sent, session) ? t('쓰던 내용을 불러왔습니다.')
          : sent!.machine && sent!.request ? t('이 세션을 시작한 결과를 확인하지 못했습니다. 고치지 않고 다시 시작하면 한 번만 시작됩니다.')
          : t('이 세션을 시작한 결과를 확인하지 못했습니다. 세션 목록에 없을 때만 다시 시작하세요.')}</p></div>
        <button type="button" disabled={submitting} onClick={startOver}>{t('비우고 새로 쓰기')}</button>
      </div>}

      {hosts.length > 1 && <div className="new-session-field new-session-machine-field">
        <label htmlFor={`${id}-machine`}>{t("컴퓨터")}</label>
        <select id={`${id}-machine`} className="new-session-machine" value={machine ?? ''} disabled={submitting} onChange={event => chooseMachine(event.target.value || undefined)}>
          {hosts.map(item => <option key={item.node ?? ''} value={item.node ?? ''}>{item.node ? item.canWork ? item.name : t("{0} (지금 사용할 수 없음)", { 0: item.name }) : t("{0} (이 컴퓨터)", { 0: item.name })}</option>)}
        </select>
      </div>}

      <fieldset className="new-session-provider-field" disabled={submitting}>
        <legend>{t("도구")}</legend>
        <div className="new-session-providers">
          {(['claude', 'codex'] as const).map(value => {
            const available = providers.some(item => item.provider === value && item.available);
            return <label key={value} className={`new-session-provider ${provider === value ? 'selected' : ''} ${!available ? 'unavailable' : ''}`}>
              <ProviderIcon provider={value} size={21} />
              <span><strong>{providerLabels[value]}</strong><small>{available ? t("사용 가능") : t("사용할 수 없음")}</small></span>
              <input type="radio" name={`${id}-provider`} value={value} checked={provider === value} disabled={!available} onChange={() => { touched.current = true; const pick = cachedPick(machine, 'chat.new', value); aim({ provider: value, model: pick.model, effort: pick.effort }); }} />
            </label>;
          })}
        </div>
      </fieldset>

      <div className="new-session-field">
        <label htmlFor={`${id}-folder`}>{t("작업 폴더")}</label>
        <div className="new-session-folder-input">
          <Folder size={16} aria-hidden="true" />
          <input ref={folderInput} id={`${id}-folder`} list={`${id}-projects`} value={cwd} placeholder={t("/Users/…/프로젝트")} required disabled={submitting} autoComplete="off" spellCheck={false} aria-describedby={`${id}-folder-help${folderError ? ` ${id}-folder-error` : ''}`} aria-invalid={!!folderError} onChange={event => { aim({ cwd: event.target.value }); setFolderError(''); }} />
        </div>
        <datalist id={`${id}-projects`}>{uniqueProjects.map(([path, label]) => <option key={path} value={path}>{label}</option>)}</datalist>
        <p id={`${id}-folder-help`} className="new-session-help">{machine ? t("{0}의 폴더 경로. 없는 폴더는 새로 만듭니다.", { 0: host?.name ?? '' }) : t("이 Mac의 폴더 경로. 없는 폴더는 새로 만듭니다.")}</p>
        {folderError && <p id={`${id}-folder-error`} className="new-session-error" role="alert">{translateMessage(folderError)}</p>}
      </div>

      <div className="new-session-field">
        <span className="new-session-label" id={`${id}-model`}>{t("모델 · 추론 수준")}</span>
        <div className="new-session-model-row" role="group" aria-labelledby={`${id}-model`}>
          <ModelPicker provider={providerHealth} value={model} disabled={submitting} onChange={next => { touched.current = true; aim({ model: next, effort: supportedEffort(providerHealth, next || providerHealth?.defaultModel, effort) }); }} />
          <EffortPicker provider={providerHealth} model={model || providerHealth?.defaultModel} value={effort} disabled={submitting} onChange={next => { touched.current = true; aim({ effort: next }); }} />
        </div>
      </div>

      <div className="new-session-field">
        <label htmlFor={`${id}-title`}>{t("세션 이름")}{' '}<span>{t("선택")}</span></label>
        <input id={`${id}-title`} value={title} maxLength={120} placeholder={t("비워두면 첫 요청으로 정해집니다")} disabled={submitting} autoComplete="off" onChange={event => setTitle(event.target.value)} />
      </div>

      <div className="new-session-field new-session-prompt-field">
        <label htmlFor={`${id}-prompt`}>{t("첫 요청")}</label>
        <textarea ref={promptInput} id={`${id}-prompt`} value={prompt} maxLength={32000} rows={5} placeholder={t("어떤 작업을 시작할까요?")} required disabled={submitting} onChange={event => setPrompt(event.target.value)} />
      </div>

      {error && <p className="new-session-error new-session-request-error" role="alert">{translateMessage(error)}</p>}
      <footer className="new-session-footer">
        <p role="status">{submitting ? t("새 세션을 시작하고 있습니다.") : connectionMessage}</p>
        <button type="submit" className="new-session-submit" disabled={submitting || unavailable || !cwd.trim() || !prompt.trim()}>
          {submitting ? <LoaderCircle size={16} className="spin" /> : <ArrowUpRight size={16} />}
          {submitting ? t("시작 중…") : t("세션 시작")}
        </button>
      </footer>
    </form>
  </dialog>, document.body);
}
