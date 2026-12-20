import { describe, expect, test } from 'bun:test';
import type { AssistantMessage, CompactionMessage, Part, StructuredError } from '@/lib/opencode/model';
import type { TurnGroupingContext } from '../lib/turns/types';
import { areRelevantTurnGroupingContextsEqual, areRenderRelevantMessagesEqual } from './renderCompare';

const finalAnswerContext: TurnGroupingContext = {
  turnId: 'turn',
  isFirstAssistantInTurn: false,
  isLastAssistantInTurn: true,
  isLatestTurn: true,
  isWorking: false,
  hasTools: false,
  hasReasoning: false,
};

describe('earlier assistant text context', () => {
  test('updates the final answer when earlier text appears, changes or disappears', () => {
    const withEarlierText = { ...finalAnswerContext, earlierAssistantText: ['Looking at the files.'] };
    const changed = { ...finalAnswerContext, earlierAssistantText: ['Looking at the files now.'] };
    expect(areRelevantTurnGroupingContextsEqual(finalAnswerContext, withEarlierText, 'answer', false)).toBe(false);
    expect(areRelevantTurnGroupingContextsEqual(withEarlierText, finalAnswerContext, 'answer', false)).toBe(false);
    expect(areRelevantTurnGroupingContextsEqual(withEarlierText, changed, 'answer', false)).toBe(false);
  });

  test('preserves equivalent rebuilt context', () => {
    expect(areRelevantTurnGroupingContextsEqual(finalAnswerContext, { ...finalAnswerContext }, 'answer', false)).toBe(true);
    expect(areRelevantTurnGroupingContextsEqual(
      { ...finalAnswerContext, earlierAssistantText: ['Looking at the files.'] },
      { ...finalAnswerContext, earlierAssistantText: ['Looking at the files.'] },
      'answer',
      false,
    )).toBe(true);
  });

  test('does not invalidate the user message for assistant decoration', () => {
    expect(areRelevantTurnGroupingContextsEqual(
      finalAnswerContext,
      { ...finalAnswerContext, earlierAssistantText: ['Looking at the files.'] },
      'user',
      true,
    )).toBe(true);
  });
});

describe('completed-turn changed files', () => {
  test('updates the final answer when a file history reference changes revision', () => {
    const current = { ...finalAnswerContext, fileDiffs: [{ turnID: 'turn', revision: 1 }] };
    const updated = { ...finalAnswerContext, fileDiffs: [{ turnID: 'turn', revision: 2 }] };
    expect(areRelevantTurnGroupingContextsEqual(current, updated, 'answer', false)).toBe(false);
    expect(areRelevantTurnGroupingContextsEqual(current, { ...current, fileDiffs: [{ turnID: 'turn', revision: 1 }] }, 'answer', false)).toBe(true);
  });

  const files = [{ file: 'src/a.ts', additions: 2, deletions: 1, turnId: 'first' }];

  test('re-renders when a file points to a different recorded turn', () => {
    const before = { ...finalAnswerContext, changedFiles: files };
    const after = { ...finalAnswerContext, changedFiles: [{ ...files[0], turnId: 'second' }] };
    expect(areRelevantTurnGroupingContextsEqual(before, after, 'answer', false)).toBe(false);
  });

  test('preserves an equivalent rebuilt file list', () => {
    const before = { ...finalAnswerContext, changedFiles: files };
    const after = { ...finalAnswerContext, changedFiles: [{ ...files[0] }] };
    expect(areRelevantTurnGroupingContextsEqual(before, after, 'answer', false)).toBe(true);
  });
});

describe('running compaction', () => {
  test('re-renders when compaction model attribution arrives or changes', () => {
    const before = { ...running, status: 'completed' as const };
    const after = { ...before, model: { providerID: 'p', id: 'm' } };
    const changed = { ...after, model: { providerID: 'other', id: 'm' } };
    const changedID = { ...after, model: { providerID: 'p', id: 'other' } };
    expect(areRenderRelevantMessagesEqual({ info: before, parts: [] }, { info: after, parts: [] })).toBe(false);
    expect(areRenderRelevantMessagesEqual({ info: after, parts: [] }, { info: changed, parts: [] })).toBe(false);
    expect(areRenderRelevantMessagesEqual({ info: after, parts: [] }, { info: changedID, parts: [] })).toBe(false);
    expect(areRenderRelevantMessagesEqual({ info: after, parts: [] }, { info: { ...after, model: { ...after.model } }, parts: [] })).toBe(true);
  });

  const running: CompactionMessage = {
    id: 'msg_compact', sessionID: 'ses_1', role: 'compaction', time: { created: 1 }, status: 'running', reason: 'auto', summary: '',
  };

  test('re-renders as the summary streams in', () => {
    const grown = { ...running, summary: 'Summary so far' };
    expect(areRenderRelevantMessagesEqual({ info: running, parts: [] }, { info: grown, parts: [] })).toBe(false);
  });

  test('updates the usage breakdown even when its total stays the same', () => {
    const tokens = { input: 5, output: 2, reasoning: 2, cache: { read: 23, write: 2 } };
    const info = { ...running, status: 'completed' as const, tokens };
    const changed = { ...info, tokens: { ...tokens, cache: { read: 24, write: 1 } } };
    expect(areRenderRelevantMessagesEqual({ info, parts: [] }, { info: changed, parts: [] })).toBe(false);
  });

  test('preserves an equivalent rebuilt record', () => {
    expect(areRenderRelevantMessagesEqual({ info: running, parts: [] }, { info: { ...running }, parts: [] })).toBe(true);
  });
});

describe('assistant error', () => {
  const assistantInfo: AssistantMessage = {
    id: 'msg_assistant',
    sessionID: 'ses_1',
    role: 'assistant',
    time: { created: 1, completed: 2 },
    agent: 'build',
    providerID: 'provider',
    modelID: 'model',
    finish: 'stop',
  };
  const error: StructuredError = { type: 'provider.transport', message: 'ECONNRESET' };
  const assistantInfoWithError: AssistantMessage = { ...assistantInfo, error };
  const parts: Part[] = [];

  test('invalidates the render when an assistant error is added or removed', () => {
    const withoutError = { info: assistantInfo, parts };
    const withError = { info: assistantInfoWithError, parts };

    expect(areRenderRelevantMessagesEqual(withoutError, withError)).toBe(false);
    expect(areRenderRelevantMessagesEqual(withError, withoutError)).toBe(false);
  });

  test('preserves a rebuilt message that retains the same error reference', () => {
    const withError = { info: assistantInfoWithError, parts };
    const rebuilt = {
      info: { ...assistantInfoWithError, time: { ...assistantInfoWithError.time } },
      parts,
    };

    expect(areRenderRelevantMessagesEqual(withError, rebuilt)).toBe(true);
  });
});
