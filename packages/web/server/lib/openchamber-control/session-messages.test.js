import { expect, it } from 'vitest';
import { createApplicationSessions } from '../agent-backends/sessions.js';
import { createSessionMessages, messageOptions } from './session-messages.js';

it('reads user references across skill and page boundaries and answers in delivery order after a fork', async () => {
  const records = [
    { id: 'first', type: 'user', text: 'Earlier' },
    { id: 'quote', type: 'synthetic', text: '选中内容', metadata: { openchamberContext: {}, openchamberPromptID: 'before-fork' } },
    { id: 'skill', type: 'synthetic', text: 'Skill body' },
    { id: 'second', type: 'user', text: 'Question' },
    { id: 'form', type: 'synthetic', text: '选项一', metadata: { source: 'openchamber-async-question' } },
  ].map((record, created) => ({ ...record, time: { created } }));
  const client = {
    session: { message: { get: async ({ messageID }) => records.find(item => item.id === messageID) } },
    message: { list: async ({ cursor, order, type }) => {
      if (type === 'user') return { data: records.filter(item => item.type === 'user') };
      const anchor = cursor && JSON.parse(Buffer.from(cursor, 'base64url'));
      const direction = anchor?.order ?? order;
      const items = direction === 'desc' ? records.toReversed() : records;
      const index = anchor ? items.findIndex(item => item.id === anchor.id) + 1 : 0;
      const data = items.slice(index, index + 1);
      const next = data.length ? Buffer.from(JSON.stringify({ id: data[0].id, order: direction })).toString('base64url') : null;
      return { data, cursor: { next } };
    } },
  };
  const read = createSessionMessages(createApplicationSessions({ openCode: async () => client }));
  for (const filter of [{}, { last: true }, { limit: 1 }, { messageNumber: 2 }, { messageId: 'second', finalOnly: false }]) {
    const page = await read('session', messageOptions({ ...filter, role: 'user', maxOutputCharsPerItem: 2 }));
    expect(page.messages).toMatchObject([{ id: 'second', context: [
      { type: 'reference', text: '选中', truncated: true },
      { type: 'answer', text: '选项', truncated: true },
    ] }]);
    if (page.next) {
      const older = await read('session', messageOptions({ cursor: page.next }));
      expect(older.messages.map(message => [message.id, message.context])).toEqual([['first', undefined]]);
    }
  }
});
