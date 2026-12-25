import { Terminal } from 'lucide-react';
import type { Session } from '../../../shared/types';
import { useI18n } from '../i18n/i18n';

/** A session that waits on its owner in a terminal: Tower cannot answer there, so it says where to go. `machine` names another computer. */
export function TerminalWaitNote({ waiting, machine }: { waiting: NonNullable<Session['waiting']>; machine?: string }) {
  const { t } = useI18n();
  return <p className="terminal-wait-note" role="status"><Terminal size={13} aria-hidden="true" /><span>{waiting.for === 'approval' ? t('승인을 기다리고 있습니다.') : t('답변을 기다리고 있습니다.')}{' '}
    {machine ? t('{0}의 터미널에서 답해야 합니다.', { 0: machine }) : t('이 세션을 연 터미널에서 답해야 합니다.')}</span></p>;
}
