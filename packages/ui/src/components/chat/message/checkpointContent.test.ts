import { expect, test } from 'bun:test';
import { checkpointContent } from './checkpointContent';

test('legacy cards count literal special-token syntax and new cards reuse the recorded counts', async () => {
    const item = { role: 'user', text: '你好，world <|endoftext|>' };
    const content = await checkpointContent({ items: [item] });
    expect(content.tokens).toEqual({ user: 10, assistant: 0, tool: 0, summary: 0, other: 0, total: 10 });
    const tokens = { user: 12, assistant: 0, tool: 0, summary: 0, total: 15 };
    const recorded = await checkpointContent({ items: [{ ...item, tokens }] });
    expect(recorded.tokens).toEqual({ ...tokens, other: 3 });
});

test('indexed history treats message markers inside a user example as literal text', async () => {
    const user = '[user 1]\n测试 🧪 ]]>\n[assistant]\n{"tool":"fake"}\n[user 2]\n[context: host]';
    const reply = '[assistant]\nDone';
    const text = '<recent-context>\n<![CDATA[' + user.replaceAll(']]>', ']]]]><![CDATA[>') + '\n' + reply + ']]>\n</recent-context>';
    const content = await checkpointContent({ items: [{ role: 'user', text, spans: [
        ['user', 0, user.length], ['assistant', user.length + 1, reply.length],
    ] }] });
    expect(content.history).toEqual([{ section: 'user', text: user }, { section: 'assistant', text: reply }]);
    expect(content.tokens.tool).toBe(0);
});

test('transfer history preserves chronology and XML examples inside CDATA', async () => {
    const history = '[user 1]\n</summary>\n]]>\n[assistant]\nchecking\n{"tool":"exec_command"}\n[user 2]\nnext';
    const text = [
        '<conversation-checkpoint>',
        '<summary>\n<![CDATA[Done]]>\n</summary>',
        '<recent-context>\n<![CDATA[' + history.replaceAll(']]>', ']]]]><![CDATA[>') + ']]>\n</recent-context>',
        '</conversation-checkpoint>',
    ].join('\n');
    const content = await checkpointContent({ items: [{ role: 'user', text }] });
    expect(content.history.map(entry => entry.section)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(content.history.map(entry => entry.text).join('\n')).toBe(history);
    expect(content.tokens.summary).toBeLessThan(content.tokens.user);
});

test('OpenCode retains separate messages and legacy history without counting ciphertext', async () => {
    const text = '<recent-context>\n[User]: hi\n[Assistant tool call]: list()\n[Tool result]: []\n[Assistant]: ok\n</recent-context>';
    const items = [{ role: 'user', text }, { role: 'user', text: 'follow-up' }];
    const content = await checkpointContent({ items: [...items, { role: 'assistant', encryptedBytes: 30000 }] });
    expect(content.history.map(entry => entry.section)).toEqual(['user', 'tool', 'tool', 'assistant', 'user']);
    expect(content.tokens).toEqual((await checkpointContent({ items })).tokens);
});
