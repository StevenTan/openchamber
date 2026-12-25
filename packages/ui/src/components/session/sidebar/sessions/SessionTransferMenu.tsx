import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';
import type { Session } from '@/lib/agent/model';
import { getSessionBackend } from '@/lib/agent/active';
import { rememberSessionBackend } from '@/lib/agent/registry';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { SessionMenuSlots } from './sessionMenuSlots';

export function SessionTransferMenu({ session, slots, disabled }: { session: Session; slots: SessionMenuSlots; disabled: boolean }) {
  const { t } = useI18n();
  const { Item } = slots;
  const backendID = session.backendID === 'antigravity' ? 'opencode' : 'antigravity';
  const backend = backendID === 'antigravity' ? 'Antigravity' : 'OpenCode';
  const transfer = getSessionBackend(session.id).client.transferSession;
  if (!transfer) return null;

  const start = async () => {
    const current = captureRuntimeInstance();
    try {
      const result = await transfer(session.id, session.directory);
      if (!current()) return;
      rememberSessionBackend(result);
      useSessionUIStore.getState().setCurrentSession(result.id, result.directory);
    } catch (error) {
      if (current()) toast.error(t('sessions.transfer.failed'), { description: error instanceof Error ? error.message : undefined });
    }
  };
  return (
    <Item disabled={disabled} onClick={() => void start()}>
      <Icon name="folder-received" className="me-1 size-4" />
      {t('sessions.transfer.menu', { backend })}
    </Item>
  );
}
