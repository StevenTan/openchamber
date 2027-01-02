import type { Message, Part } from './model.js'

const marker = ':::turn_summary'

function insideFence(body: string) {
  let fence = ''
  for (const line of body.split('\n')) {
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd())
    if (!run) continue
    if (fence) {
      if (run[1].startsWith(fence) && !run[2]) fence = ''
    } else if (run[1][0] !== '`' || !run[2].includes('`')) fence = run[1]
  }
  return Boolean(fence)
}

function visiblePrefix(text: string, streaming: boolean) {
  if (!streaming) return text
  const last = text.lastIndexOf('\n')
  if (last <= 0 || text.length === last + 1 || text.length - last > marker.length) return text
  if (!marker.startsWith(text.slice(last + 1))) return text
  const body = text.slice(0, last).trimEnd()
  return body && !insideFence(body) ? body : text
}

export function splitTurnSummary(text: string, streaming = false) {
  const start = text.lastIndexOf('\n' + marker)
  if (start < 0) return { text: visiblePrefix(text, streaming) }
  const body = text.slice(0, start).trimEnd()
  if (!body || insideFence(body)) return { text: visiblePrefix(text, streaming) }
  const suffix = text.slice(start + 1 + marker.length)
  const opening = /^[ \t]*\r?\n/.exec(suffix)
  if (!opening) return { text: streaming && /^[ \t]*\r?$/.test(suffix) ? body : visiblePrefix(text, streaming) }
  const content = suffix.slice(opening[0].length)
  const close = /^:::[ \t]*\r?$/m.exec(content)
  if (!close) return { text: streaming ? body : text }
  const summary = content.slice(0, close.index).trim()
  if (!summary || content.slice(close.index + close[0].length).trim()) return { text: visiblePrefix(text, streaming) }
  return { text: body, summary }
}

export function finalAnswerText(info: { finish?: string | null | undefined; error?: unknown; time?: { completed?: number | null | undefined } }, text: string) {
  return info.finish === 'stop' && info.time?.completed != null && !info.error ? splitTurnSummary(text).text : text
}

export function projectTurnSummary(info: Message, parts: Part[], live = false, index = parts.length - 1): Part[] {
  if (info.role !== 'assistant' || info.error || info.closedLocally) return parts
  const streaming = live && info.time.completed == null && !info.finish
  if (!streaming && (info.finish !== 'stop' || info.time.completed == null)) return parts
  const last = parts[index]
  if (last?.type !== 'text' || last.metadata?.openchamberTurnSummary) return parts
  const { text, summary } = splitTurnSummary(last.text, streaming)
  if (text === last.text) return parts
  const projected = parts.slice()
  projected[index] = {
    ...last, text,
    ...summary && !streaming && { metadata: { ...last.metadata, openchamberTurnSummary: summary } },
  }
  return projected
}
