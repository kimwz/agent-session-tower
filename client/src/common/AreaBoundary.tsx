import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, RotateCw, TriangleAlert, X } from 'lucide-react';
import { useI18n } from '../i18n/i18n';
import { PartLoadError, towerReplaced } from './lazy-part';

interface AreaBoundaryProps {
  /** What stopped, in the owner's words. */
  area: string;
  /** What the area shows. Opening something else there tries again by itself. */
  showing?: string;
  /** Leaves an area that can be closed. */
  onClose?: () => void;
  /** For an area the page does without: its failure can be put away until the next one. */
  dismissible?: boolean;
  /** Draws the failure in the area's own frame. */
  frame?: (failure: ReactNode) => ReactNode;
  /** The whole page stopped: nothing else is left to use. */
  whole?: boolean;
  children: ReactNode;
}
interface Failed { error: unknown }
interface AreaState { failed?: Failed; dismissed?: boolean }

/** Keeps an error thrown while drawing one area of the page inside that area; without it React removes the whole page. */
export class AreaBoundary extends Component<AreaBoundaryProps, AreaState> {
  state: AreaState = {};
  static getDerivedStateFromError(error: unknown): AreaState { return { failed: { error }, dismissed: false }; }
  componentDidCatch(error: unknown, info: ErrorInfo) { console.error(`Tower: "${this.props.area}" stopped.`, error, info.componentStack); }
  componentDidUpdate(previous: AreaBoundaryProps, { failed }: AreaState) {
    // Only what had failed before the change: what is opened now had its own chance, and is not tried in a loop.
    if (failed && previous.showing !== this.props.showing) this.retry();
  }
  componentWillUnmount() { this.loadAnew(); }
  /** A part that did not load is asked for again the next time it is shown, here or after leaving and coming back. */
  private loadAnew() {
    const error = this.state.failed?.error;
    if (error instanceof PartLoadError) error.again();
  }
  retry = () => { this.loadAnew(); this.setState({ failed: undefined }); };
  render() {
    const { area, onClose, dismissible, frame, whole, children } = this.props, { failed, dismissed } = this.state;
    if (!failed) return children;
    if (dismissed) return null;
    const failure = <AreaFailure area={area} error={failed.error} onRetry={this.retry} onClose={dismissible ? () => this.setState({ dismissed: true }) : onClose} whole={whole} />;
    return frame ? frame(failure) : failure;
  }
}

/** A dialog draws nothing where it stands in the page, so its failure is shown over the page while it is open. */
export function DialogBoundary({ area, open, onClose, children }: { area: string; open: boolean; onClose: () => void; children: ReactNode }) {
  return <AreaBoundary area={area} showing={String(open)} onClose={onClose}
    frame={failure => open ? createPortal(<div className="area-failure-over"><div role="alertdialog" aria-label={area}>{failure}</div></div>, document.body) : null}>{children}</AreaBoundary>;
}

export function AreaFailure({ area, error, onRetry, onClose, whole }: { area: string; error: unknown; onRetry: () => void; onClose?: () => void; whole?: boolean }) {
  const { t } = useI18n();
  const unloaded = error instanceof PartLoadError;
  const [replaced, setReplaced] = useState(false);
  useEffect(() => {
    let current = true;
    setReplaced(false);
    if (unloaded) void towerReplaced().then(value => { if (current) setReplaced(value); });
    return () => { current = false; };
  }, [error, unloaded]);
  const message = error instanceof Error ? error.message : String(error);
  return <section className={`area-failure ${whole ? 'whole' : ''}`} role="alert">
    <TriangleAlert size={22} aria-hidden="true" />
    <h2>{replaced ? t('새 버전으로 바뀌어 이 화면을 열 수 없습니다') : unloaded ? t('{0}: 화면을 불러오지 못했습니다', { 0: area }) : whole ? t('화면을 그리다가 문제가 생겼습니다') : t('{0}: 화면에 문제가 생겼습니다', { 0: area })}</h2>
    <p>{replaced ? t('새로 고치면 열립니다. 첨부한 파일이나 저장하지 않은 내용이 있으면 먼저 마무리하세요.')
      : unloaded ? t('연결이 잠시 끊겼을 수 있습니다. 다시 시도해도 열리지 않으면 새로 고치세요.')
      : whole ? t('진행 중인 작업은 계속됩니다. 다시 시도해도 같으면 새로 고치세요.') : t('다른 화면은 그대로 쓸 수 있고, 진행 중인 작업도 계속됩니다.')}</p>
    <div className="area-failure-actions">
      {!replaced && <button type="button" className="secondary-button" onClick={onRetry}><RotateCw size={13} />{t('다시 시도')}</button>}
      {(unloaded || whole) && <button type="button" className="secondary-button" onClick={() => window.location.reload()}><RefreshCw size={13} />{t('새로 고침')}</button>}
      {onClose && <button type="button" className="secondary-button" onClick={onClose}><X size={13} />{t('닫기')}</button>}
    </div>
    {!unloaded && message && <details><summary>{t('오류 내용')}</summary><code>{message}</code></details>}
  </section>;
}
