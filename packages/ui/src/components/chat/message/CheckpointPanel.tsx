import { useCheckpoint } from '@/hooks/useCheckpoint';
import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';
import { getCurrentIntlLocale, useI18n } from '@/lib/i18n';
import type { Message } from '@/lib/opencode/model';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionMessagesSelector } from '@/sync/session-message-hooks';

type Tab = 'summary' | 'history' | 'raw';
type Props = React.PropsWithChildren<{ message: Extract<Message, { role: 'compaction' }> }>;

const PendingTransfer = ({ message }: Pick<Props, 'message'>) => {
    const { t } = useI18n();
    const directory = useSessionUIStore.getState().getDirectoryForSession(message.sessionID);
    const delivered = useSessionMessagesSelector(message.sessionID, directory ?? undefined, messages =>
        messages.some(item => item.role === 'synthetic' && item.metadata?.transferCheckpoint === true
            && !item.metadata.openchamberImported));
    return delivered ? null : <p>{t('chat.compaction.pending')}</p>;
};

export const CheckpointPanel: React.FC<Props> = ({ message, children }) => {
    const { t } = useI18n();
    const { summary } = message;
    const [tab, setTab] = React.useState<Tab>(summary.trim() ? 'summary' : 'raw');
    const { details, content, failed, retry } = useCheckpoint(message, tab !== 'summary');

    const tabs = {
        summary: t('chat.compaction.summary'),
        history: t('chat.compaction.history'),
        raw: t('chat.compaction.raw'),
    };
    const labels = {
        summary: tabs.summary,
        user: t('contextSidebar.breakdown.user'),
        assistant: t('contextSidebar.breakdown.assistant'),
        tool: t('contextSidebar.breakdown.toolCalls'),
        other: t('chat.formCard.other'),
        total: t('chat.todo.total'),
    };
    const format = (value: number) => value.toLocaleString(getCurrentIntlLocale());
    const copy = async () => {
        const text = tab === 'summary' ? summary
            : tab === 'history' ? content?.history.map(entry => entry.text).join('\n')
            : details?.items.map(item => 'text' in item ? item.text
                : '[' + t('chat.compaction.encrypted', { bytes: format(item.encryptedBytes) }) + ']').join('\n\n');
        if (!text) return;
        if ((await copyTextToClipboard(text)).ok) toast.success(t('chat.generatedResult.actions.copied'));
        else toast.error(t('chat.messageSelection.toast.copyFailed'));
    };
    const canCopy = tab === 'summary' ? !!summary.trim() : tab === 'history' ? !!content?.history.length
        : details?.items.some(item => 'text' in item);
    const body = () => {
        if (tab === 'summary') return children;
        if (failed) return (
            <div role="alert">
                {t('chat.compaction.loadFailed')}
                <Button size="xs" variant="ghost" onClick={retry}>{t('common.image.retry')}</Button>
            </div>
        );
        if (!details || !content) return <div role="status">{details === null ? t('chat.compaction.unavailable') : t('common.loading')}</div>;
        return (
            <>
                {details.pending && <PendingTransfer message={message} />}
                {tab === 'raw' && details.reconstructed && <p>{t('chat.compaction.reconstructed')}</p>}
                {details.partial && <p>{t('chat.compaction.partial')}</p>}
                <p className="typography-meta text-muted-foreground">{t('chat.compaction.estimate')} · <bdi>o200k_base</bdi></p>
                <dl className="flex flex-wrap gap-x-3 gap-y-1 pb-3 typography-meta text-muted-foreground tabular-nums">
                    {(['summary', 'user', 'assistant', 'tool', 'other', 'total'] as const).map(key => (
                        <div key={key} className="flex gap-1">
                            <dt>{labels[key]}</dt>
                            <dd className="text-foreground">{format(content.tokens[key])}</dd>
                        </div>
                    ))}
                </dl>
                {tab === 'history' ? content.history.length ? content.history.map(({ section, text }, index) => (
                    <div key={index} className="border-t border-edge-muted py-2 whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">
                        {section !== 'other' && !text.startsWith('[') && <span className="block typography-meta text-muted-foreground">{labels[section]}</span>}
                        {text}
                    </div>
                )) : !details.partial && t('chat.compaction.noHistory') : details.items.map((item, index) => (
                    <div key={index} className="border-t border-edge-muted py-2">
                        <div className="typography-meta text-muted-foreground">{item.role}</div>
                        {'text' in item ? <pre dir="ltr" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</pre>
                            : t('chat.compaction.encrypted', { bytes: format(item.encryptedBytes) })}
                    </div>
                ))}
            </>
        );
    };
    return (
        <div className="min-w-0 rounded-lg border border-edge-muted">
            <div className="flex flex-wrap items-center gap-1 border-b border-edge-muted p-1">
                {(['summary', 'history', 'raw'] as const).map(key => (
                    <Button key={key} size="xs" variant="ghost" aria-pressed={tab === key} disabled={key === 'summary' && !summary.trim()}
                        className="aria-pressed:bg-muted" onClick={() => setTab(key)}>
                        {tabs[key]}
                    </Button>
                ))}
                <Button variant="ghost" size="xs" className="ms-auto" disabled={!canCopy}
                    aria-label={t('chat.generatedResult.actions.copy')} onClick={copy}>
                    <Icon name="file-copy" className="h-3.5 w-3.5" />
                </Button>
            </div>
            <ScrollableOverlay key={tab} outerClassName="max-h-[60vh]" className="p-3" useScrollShadow scrollShadowSize={36} data-scrollable="true">
                {body()}
            </ScrollableOverlay>
        </div>
    );
};
