import React from 'react';
import { useI18n } from '@/lib/i18n';

const plainRecap = (recap: string): string => recap
  .replace(/`([^`]+)`/g, '$1')
  .replace(/\*\*([^*]+)\*\*/g, '$1');

export const TurnRecap = React.memo(({ recap, isMobile }: { recap: string; isMobile: boolean }) => {
  const { t } = useI18n();
  const text = plainRecap(recap);
  return (
    <div className="oc-recap-hint" aria-label={t('chat.recap.aria')} title={text}>
      <span className={`typography-meta text-muted-foreground ${isMobile ? 'line-clamp-3' : 'line-clamp-2'}`}>
        <span className="italic text-muted-foreground">{t('chat.recap.label')} </span>
        {text}
      </span>
    </div>
  );
});

TurnRecap.displayName = 'TurnRecap';
