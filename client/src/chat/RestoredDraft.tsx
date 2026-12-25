import { History, X } from 'lucide-react';
import { useI18n } from '../i18n/i18n';
import { dismissRestoredNotice, restoredNotice, type getComposerState } from './chat-drafts';

/** Above a composer whose words came back after a reload: what did not come back with them, and whether they may already have been sent. */
export function RestoredDraft({ sessionId, state }: { sessionId: string; state: ReturnType<typeof getComposerState> }) {
  const { t } = useI18n();
  const notice = restoredNotice(state);
  if (!notice) return null;
  return <div className="restored-draft" role="status"><History size={15} aria-hidden="true" />
    <div>
      {notice.sent === 'once' && <p>{t('이 요청을 보내던 중에 화면이 닫혔습니다. 고치지 않고 다시 보내면 한 번만 처리됩니다.')}</p>}
      {notice.sent === 'unknown' && <p>{t('이 요청을 보내던 중에 화면이 닫혀 전달됐는지 확인하지 못했습니다. 대화에 없을 때만 다시 보내세요.')}</p>}
      {notice.files.length > 0 && <p>{t('첨부한 파일은 새로고침하면 남지 않습니다. 필요하면 다시 첨부하세요: {0}', { 0: notice.files.join(', ') })}</p>}
    </div>
    <button type="button" aria-label={t('복원 안내 닫기')} onClick={() => dismissRestoredNotice(sessionId)}><X size={13} /></button>
  </div>;
}
