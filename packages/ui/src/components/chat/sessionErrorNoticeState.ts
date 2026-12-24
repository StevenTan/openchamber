import type { Message, Session, StructuredError } from '@/lib/opencode/model';

export type LastMessageState = {
  role: Message['role'];
  timestamp: number;
  hasError: boolean;
} | null;

export type StoredFailure = {
  outcome: Session['outcome'];
  idle: number | undefined;
  userStopped: number | undefined;
  recordedError: StructuredError | null;
  parentToolError: string | null;
} | null;

export function storedTurnNotice(failure: StoredFailure, last: LastMessageState): 'error' | 'stopped' | null {
  if (!failure || !last) return null;
  if (last.role === 'assistant' && !last.hasError && failure.recordedError) return 'error';
  if (last.role !== 'user') return null;
  if (failure.outcome === 'interrupted' && failure.idle !== undefined) {
    if (failure.idle < last.timestamp) return null;
    if (failure.userStopped === failure.idle && !failure.recordedError && !failure.parentToolError) return 'stopped';
  }
  return 'error';
}

export const readLastMessageState = (last: Message | null | undefined): LastMessageState => {
  if (!last) return null;
  if (last.role === 'assistant') {
    const completed = last.time.completed ?? 0;
    return {
      role: last.role,
      timestamp: completed > 0 ? completed : last.time.created,
      hasError: Boolean(last.error),
    };
  }
  return { role: last.role, timestamp: last.time.created, hasError: false };
};

export const findRecordedTurnError = (messages: readonly Message[] | undefined): StructuredError | null => {
  if (!messages) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user' || message.role === 'assistant') return null;
    if (message.role === 'idle') return message.outcome === 'failed' ? message.error ?? null : null;
  }
  return null;
};

const UNANSWERED_RECHECK_DELAYS_MS: readonly number[] = [0, 10_000, 30_000];

type RecheckScheduler = {
  setTimeout: (callback: () => void, ms: number) => number;
  clearTimeout: (handle: number) => void;
};

export const scheduleUnansweredRechecks = (
  refetch: () => Promise<void>,
  scheduler: RecheckScheduler,
  onSettled: () => void = () => undefined,
  delays: readonly number[] = UNANSWERED_RECHECK_DELAYS_MS,
): (() => void) => {
  let cancelled = false;
  const settle = () => {
    if (!cancelled) onSettled();
  };
  const handles = delays.map((delay) => scheduler.setTimeout(() => {
    if (cancelled) return;
    void refetch().then(settle, settle);
  }, delay));
  return () => {
    cancelled = true;
    for (const handle of handles) scheduler.clearTimeout(handle);
  };
};
