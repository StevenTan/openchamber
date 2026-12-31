import type { CheckpointDetails, CheckpointSpan, CheckpointTokens } from '@openchamber/sdk/conversations/http';
import type { CompactionMessage } from '@openchamber/sdk/conversations/model';

type Section = CheckpointSpan[0];
type HistoryEntry = { section: Section; text: string };

const cachedCounts = new WeakMap<object, Map<number, CheckpointTokens>>();

function sectionText(text: string, name: 'summary' | 'recent-context') {
    const start = '<' + name + '>\n';
    const end = '\n</' + name + '>';
    const from = text.indexOf(start);
    if (from < 0) return { value: '', rest: text };
    const body = from + start.length;
    const cdata = text.startsWith('<![CDATA[', body);
    const to = cdata ? text.indexOf(']]>' + end, body) : text.indexOf(end, body);
    if (to < 0) return { value: '', rest: text };
    return {
        value: cdata ? text.slice(body + 9, to).replaceAll(']]]]><![CDATA[>', ']]>') : text.slice(body, to),
        rest: text.slice(to + end.length + (cdata ? 3 : 0)),
    };
}

function splitLegacyHistory(text: string): HistoryEntry[] {
    return text.split(/\n(?=\[user \d+\]$|\[assistant\]$|\[context: [^\n]+\]$|\{"tool":|\[(?:User|Assistant|Assistant tool call|Tool result|Tool error|Synthetic context|Shell)\]:)/m).map(entry => {
        if (entry.startsWith('[user ') || entry.startsWith('[User]:')) return { section: 'user', text: entry };
        if (entry.startsWith('[assistant]') || entry.startsWith('[Assistant]:')) return { section: 'assistant', text: entry };
        if (entry.startsWith('{"tool":') || /^\[(?:Assistant tool call|Tool result|Tool error|Shell)\]:/.test(entry)) {
            return { section: 'tool', text: entry };
        }
        return { section: 'other', text: entry };
    });
}

export async function checkpointContent(details: CheckpointDetails, notice: CheckpointDetails | CompactionMessage = details) {
    const history: HistoryEntry[] = [];
    const tokens = { summary: 0, user: 0, assistant: 0, tool: 0, other: 0, total: 0 };
    for (const [index, item] of details.items.entries()) {
        if (!('text' in item)) continue;
        const text = item.text;
        const wrapped = text.startsWith('<conversation-checkpoint>');
        const summary = wrapped ? sectionText(text, 'summary') : { value: '', rest: text };
        const entries: HistoryEntry[] = [];
        if (wrapped || text.startsWith('<recent-context>')) {
            const recent = sectionText(summary.rest, 'recent-context').value;
            if (item.spans) {
                for (const [section, start, length] of item.spans) {
                    entries.push({ section, text: recent.slice(start, start + length) });
                }
            } else if (recent) entries.push(...splitLegacyHistory(recent));
        } else if (item.role === 'user' || item.role === 'assistant' || item.role === 'tool') {
            entries.push({ section: item.role, text });
        }
        history.push(...entries);
        let counts = item.tokens ?? cachedCounts.get(notice)?.get(index);
        if (!counts) {
            const { measureCheckpoint } = await import('@openchamber/sdk/conversations/o200k');
            counts = measureCheckpoint(text, summary.value, entries);
            const cached = cachedCounts.get(notice) ?? new Map<number, CheckpointTokens>();
            cached.set(index, counts);
            cachedCounts.set(notice, cached);
        }
        for (const key of ['summary', 'user', 'assistant', 'tool', 'total'] as const) tokens[key] += counts[key];
    }
    tokens.other = Math.max(0, tokens.total - tokens.summary - tokens.user - tokens.assistant - tokens.tool);
    return { history, tokens };
}
