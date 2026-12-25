import { useCallback, useMemo, type RefObject } from 'react';
import { CircleHelp, Monitor, PanelLeftClose, PanelLeftOpen, ShieldCheck, WifiOff, X } from 'lucide-react';
import { BrandMark } from '../common/Icons';
import { translate as t } from '../i18n/i18n';
import { localPart, nodeOf } from '../remote/scope';
import { secretFolderChoices, type SecretCanvas } from '../secrets/secrets-client';
import type { SessionList } from '../sessions/use-session-list';
import { SettingsButton } from '../settings/SettingsButton';
import type { SettingsContext } from '../settings/SettingsDialog';
import { PageSwitch, type TowerPage } from '../todo/PageSwitch';
import { RunnerUpdateBadge, TowerUpdateBadge } from './AutoUpdate';
import type { Navigation } from './use-navigation';
import type { TowerSnapshot } from './use-tower-snapshot';

/** The bar over both pages, with what hangs from it: the settings, the lost connection's banner and the help. */
export function AppHeader({ tower, nav, list, toggleRef, refresh }: { tower: TowerSnapshot; nav: Navigation; list: SessionList; toggleRef: RefObject<HTMLButtonElement | null>; refresh: () => void }) {
  const { snapshot, hosts, connection, token } = tower;
  const { page, shownPage, choosePage, sidebarOpen, toggleSidebar, todoSidebarOpen, onTodoSidebarOpen, showHelp, setShowHelp, selectSession } = nav;
  const { projects, mainSessions, showHidden, setShowHidden } = list;
  // Triggers and the sharing list belong to each computer; this computer's panel reaches joined computers' triggers too.
  const localProjects = useMemo(() => projects.filter(([key]) => !nodeOf(key)), [projects]);
  // Secret sharing picks among the folders of every computer and names each computer as the canvas does.
  const secretCanvas = useMemo((): SecretCanvas => ({ folders: secretFolderChoices(projects, hosts), hosts }), [projects, hosts]);
  const triggerComputers = useMemo(() => hosts.flatMap(host => host.node ? [{ node: host.node, name: host.name, providers: host.providers, ready: Boolean(host.triggers), connected: host.status === 'connected', models: Boolean(host.models), permissions: Boolean(host.following) }] : []), [hosts]);
  // What a trigger on another computer can aim at, named as that computer knows it.
  const triggerTargets = useCallback((node: string) => ({
    projects: projects.filter(([key]) => nodeOf(key) === node).map(([key, title]): [string, string] => [localPart(key), title]),
    sessions: mainSessions.filter(session => session.node === node).map(session => ({ ...session, id: localPart(session.id), cwd: localPart(session.cwd) })),
  }), [projects, mainSessions]);
  const settingsContext = useMemo((): SettingsContext => ({ token, triggers: snapshot?.triggers, providers: snapshot?.providers || [], projects: localProjects, secretCanvas,
    computers: triggerComputers, targets: triggerTargets, controlledBy: snapshot?.controlledBy || [], showHidden, onShowHiddenChange: setShowHidden, onOpenSession: selectSession }),
  [token, snapshot?.triggers, snapshot?.providers, localProjects, secretCanvas, triggerComputers, triggerTargets, snapshot?.controlledBy, showHidden, setShowHidden, selectSession]);
  return <>
    <header className="app-header"><div className="brand">
      {page === 'todo'
        ? <button className="icon-button sidebar-toggle" onClick={() => onTodoSidebarOpen(!todoSidebarOpen)} aria-label={todoSidebarOpen ? t("할 일 목록 접기") : t("할 일 목록 열기")} title={todoSidebarOpen ? t("할 일 목록 접기") : t("할 일 목록 열기")} aria-expanded={todoSidebarOpen}>{todoSidebarOpen ? <PanelLeftClose size={19} /> : <PanelLeftOpen size={19} />}</button>
        : <button ref={toggleRef} className="icon-button sidebar-toggle" onClick={toggleSidebar} aria-label={sidebarOpen ? t("세션 목록 접기") : t("세션 목록 열기")} title={sidebarOpen ? t("세션 목록 접기") : t("세션 목록 열기")} aria-controls="session-sidebar" aria-expanded={sidebarOpen}>{sidebarOpen ? <PanelLeftClose size={19} /> : <PanelLeftOpen size={19} />}</button>}
      <span className="brand-mark"><BrandMark /></span><h1>Agent Session Tower</h1><span className="brand-local">local</span><PageSwitch page={shownPage} onChange={choosePage} /></div>
      <div className="header-center"><Monitor size={13} /><span>{snapshot?.hostname || t("이 Mac")}</span><span className="header-divider" /><span className="localhost">{window.location.host}</span></div>
      <div className="header-actions"><span className={`connection-state ${connection}`} role="status">{connection === 'offline' ? <WifiOff size={12} /> : <i />}{connection === 'connected' ? t("실시간 연결") : connection === 'offline' ? t("재연결 중") : t("연결 중")}</span>
        <TowerUpdateBadge snapshot={snapshot} /><RunnerUpdateBadge snapshot={snapshot} token={token} />
        <button className={`icon-button ${showHelp ? 'active' : ''}`} title={t("사용 안내")} aria-label={t("사용 안내")} aria-expanded={showHelp} onClick={() => setShowHelp(!showHelp)}><CircleHelp size={18} /></button>
        <SettingsButton context={settingsContext} joined={snapshot?.controllerJoined} /></div></header>
    {connection === 'offline' && <div className="connection-banner" role="alert"><WifiOff size={14} /><span>{t("Monitor와의 연결이 끊겼습니다. 저장된 화면을 표시하며 자동으로 다시 연결합니다.")}</span><button onClick={refresh}>{t("다시 확인")}</button></div>}
    {showHelp && <HelpPopover page={page} onClose={() => setShowHelp(false)} />}
  </>;
}

function HelpPopover({ page, onClose }: { page: TowerPage; onClose: () => void }) {
  return <div className="help-popover"><div className="help-heading"><h2>{t("내 컴퓨터의 에이전트를 한눈에")}</h2><button className="icon-button" onClick={onClose} aria-label={t("안내 닫기")}><X size={15} /></button></div>
    <p>{t("Claude Code와 Codex의 로컬 세션 기록을 자동으로 읽습니다. 그래프의 에이전트를 선택하면 실제 대화를 보고 작업을 이어갈 수 있습니다.")}</p>
    <div className="help-statuses"><span><i className="legend-dot working" /><b>{t("작업 중")}</b>{t("현재 실행 중인 작업")}</span><span><i className="legend-dot idle" /><b>{t("대기 중")}</b>{t("입력이나 다음 작업 대기")}</span><span><i className="legend-dot completed" /><b>{t("완료")}</b>{t("작업 종료가 기록된 세션")}</span></div>
    <p>{t("상태는 프로세스와 세션 기록을 함께 확인합니다. 대화 상단의 프로젝트 이름을 누르면 상태 판단 근거를 볼 수 있습니다.")}</p>
    <div className="help-privacy"><ShieldCheck size={16} /><span>{t("로컬에서 실행됩니다. 새 요청은 해당 CLI와 기존 로그인 계정을 사용합니다.")}</span></div>
    {page === 'todo' ? <div className="help-shortcuts">
      <span><kbd>1</kbd> <kbd>2</kbd> {t("캔버스·할 일 전환")}</span>
      <span><kbd>Q</kbd> {t("작업 추가")}</span>
      <span><kbd>/</kbd> {t("할 일 검색")}</span>
      <span><kbd>B</kbd> <kbd>C</kbd> {t("보드·캘린더 (다시 누르면 돌아감)")}</span>
      <span><kbd>Shift V</kbd> {t("보드·캘린더 전환")}</span>
      <span><kbd>W</kbd> <kbd>M</kbd> {t("캘린더 주·월 (다시 누르면 돌아감)")}</span>
      <span><kbd>T</kbd> {t("전체에서 오늘 표시 켜기·끄기")}</span>
      <span><kbd>↑↓←→</kbd> {t("작업 고르기")}</span>
      <span><kbd>Enter</kbd> {t("고른 작업 열기")}</span>
      <span><kbd>E</kbd> {t("고른 작업 완료")}</span>
      <span><kbd>Shift E</kbd> {t("완료 및 후속작업")}</span>
      <span><kbd>N</kbd> {t("후속 작업 추가")}</span>
      <span><kbd>V</kbd> {t("목록 이동 (숫자·↑↓ Enter)")}</span>
      <span><kbd>G A</kbd> {t("전체로 이동")}</span>
      <span><kbd>G T</kbd> {t("오늘로 이동")}</span>
      <span><kbd>G U</kbd> {t("다가오는으로 이동")}</span>
      <span><kbd>G I</kbd> {t("관리함으로 이동")}</span>
      <span><kbd>Esc</kbd> {t("닫기·선택 해제")}</span>
      <span><kbd>⌘ Z</kbd> {t("마지막 변경 되돌리기")}</span>
    </div> : <div className="help-shortcuts">
      <span><kbd>1</kbd> <kbd>2</kbd> {t("캔버스·할 일 전환")}</span>
      <span><kbd>/</kbd> {' '}{t("세션 검색")}</span>
      <span><kbd>Shift N</kbd> {t("새 세션")}</span>
      <span><kbd>Shift P</kbd> Auto Prompt</span>
      <span><kbd>Shift A</kbd> {t("숨긴 폴더 표시 전환")}</span>
      <span><kbd>Esc</kbd> {' '}{t("대화 닫기")}</span>
      <span><kbd>⌘ Enter</kbd> {' '}{t("요청 보내기")}</span>
    </div>}
  </div>;
}
