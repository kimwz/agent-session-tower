import type { CSSProperties, ReactNode } from 'react';
import { useI18n } from '../i18n/i18n';
import { useChatAppearance } from './chat-appearance';

/** A conversation that failed keeps its panel and the room made for it, so it can be closed and nothing beside it is covered. */
export function FailedChat({ widthProperty, children }: { widthProperty?: string | null; children: ReactNode }) {
  const { t } = useI18n();
  const { width } = useChatAppearance(widthProperty);
  return <><div className="chat-panel-spacer" aria-hidden="true" style={{ width, flexBasis: width }} /><aside className="chat-panel" style={{ '--chat-width': `${width}px` } as CSSProperties} aria-label={t('세션 대화')}>{children}</aside></>;
}
