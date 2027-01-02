import path from 'node:path';
import type { JsonValue, ToolPart } from '@openchamber/sdk/conversations/model';
import { isRecord, isString } from '../shared/object-guards.js';
import { excerpt } from './tool-history.js';

type Encoding = Pick<typeof import('@openchamber/sdk/conversations/o200k'), 'countText' | 'excerptTokens'>;
interface ScriptSource {
  raw: string;
  preview: string;
  summary: string;
  inputFile: string;
  failed: boolean;
  running: boolean;
  children: ToolPart[];
}
type Script = ReturnType<typeof scriptActivity>;
export interface ScriptRow {
  line: string;
  script?: Script;
}

const WINDOW = 40;

function scriptExcerpt(raw: string, limit: number, encoding: Encoding) {
  if (raw.length <= 4096) return encoding.excerptTokens(raw, limit / 2 - 6);
  let bytes = limit * 4;
  while (bytes > 0) {
    const preview = excerpt(raw, bytes);
    const tokens = encoding.countText(preview);
    if (tokens <= limit) return preview;
    bytes = Math.floor(bytes * (limit - 6) / tokens);
  }
  return '';
}

function mentions(text: string, name: string) {
  if (!name) return false;
  for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + name.length)) {
    if (!/[\w.-]/.test(text[i - 1] ?? '') && !/[\w.-]/.test(text[i + name.length] ?? '')) return true;
  }
  return false;
}

const filesIn = (text: string) => Array.from(text.matchAll(/(?:^|[^\w.-])([\w.-]{2,100}\.(?:py|ipynb|tsx?|jsx?|mjs|rs|go|cpp|cc|h|hpp|c|sh|md|txt|sql|toml|yaml|yml|conf|xml|jsonl?|csv|tsv|log|pb|so|parquet|pkl|gz|npz|npy|html|css|java|patch|diff))(?=[^\w.-]|$)/gi),
  match => match[1]).filter(isString).filter(file => !['README.md', 'SKILL.md', 'AGENTS.md'].includes(file));

export function scriptActivity({ children, ...source }: ScriptSource) {
  const written = new Set<string>();
  const names = new Set<string>();
  const uses: { name: string; id: string }[] = [];
  const cmds: string[] = [];
  let wait = children.length > 0;
  for (const child of children) {
    const name = child.tool.replace(/^openchamber_commands_/, '');
    const { state } = child;
    const { key, cmd, chars, close_stdin, patchText } = state.input;
    const metadata = state.status === 'pending' ? undefined : state.metadata;
    const session = state.input.session_id ?? metadata?.session_id;
    if (name !== 'clock_sleep' && !(name === 'write_stdin' && !chars && !close_stdin
      && state.input.offset == null && state.input.length == null)) wait = false;
    if (name === 'exec_command') {
      if (isString(cmd)) cmds.push(cmd);
    }
    if ((name === 'exec_command' || name === 'write_stdin') && session != null) uses.push({ name, id: String(session) });
    if (isString(key) && (name === 'load' || (state.status === 'completed' && (name === 'store' || name === 'delete_store')))) {
      uses.push({ name, id: key });
    }
    const file = state.input.path ?? state.input.filePath ?? state.input.file_path ?? state.input.filename;
    if (isString(file)) {
      const base = path.basename(file);
      names.add(base);
      if (name === 'file_edit' || name === 'file_write' || name === 'file_patch') written.add(base);
    }
    if (Array.isArray(metadata?.files) && metadata.files.length) {
      for (const change of metadata.files) {
        if (!isRecord(change)) continue;
        if (isString(change.file)) written.add(path.basename(change.file));
        if (isString(change.movedFrom)) written.add(path.basename(change.movedFrom));
      }
    } else if (name === 'file_patch' && isString(patchText)) {
      for (const match of patchText.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
        if (match[1]) written.add(path.basename(match[1].trim()));
      }
    }
  }
  const cmd = cmds.join('\n');
  for (const file of [...written, ...filesIn(cmd)]) names.add(file);
  return { ...source, cmd, written, names, wait, uses };
}

function analyze(rows: (ScriptRow & { script: Script })[]) {
  const commands = new Set<string>();
  const keys = new Map<string, number>();
  const sessions = new Map<string, number>();
  const owners = new Map<string, number>();
  const modified = new Set<string>();
  const repeated = new Set<string>();
  const reused = new Set<number>();
  const mark = (index: number | undefined) => { if (index !== undefined) reused.add(index); };

  const scripts = rows.map((row, index) => {
    const { script } = row;
    const { written, names, cmd, wait, uses } = script;
    const stores = new Set<string>();
    for (const { name, id } of uses) {
      if (name === 'exec_command') sessions.set(id, index);
      if (name === 'write_stdin') mark(sessions.get(id));
      if (name === 'load') mark(keys.get(id));
      if (name === 'store') {
        keys.set(id, index);
        stores.add(id);
      }
      if (name === 'delete_store') keys.delete(id);
    }
    for (const file of names) {
      const previous = owners.get(file);
      if (previous !== undefined) {
        repeated.add(file);
        mark(previous);
      }
      if (written.has(file)) modified.add(file);
      if (written.has(file) || !modified.has(file)) owners.set(file, index);
    }
    let score = script.failed ? 5 : 0;
    if (written.size || /\bgit\s+(?:add|commit|merge|push|rebase|cherry-pick|reset|restore|switch|checkout)\b|\b(?:deploy|kubectl apply)\b/.test(cmd)) score += 5;
    if (stores.size) score += 2;
    if ([...names].some(file => !mentions(script.summary, file))) score += 3;
    if (/\.(?:filter|sort|reduce|match|includes|find|test|replace|every|some|indexOf|map)\s*\(|\b(?:if|for|while)\s*\(/.test(script.raw)) score += 3;
    if (/--[a-z][\w-]+|\b[0-9a-f]{7,40}\b/.test(cmd)) score += 2;
    if (/\b(?:cat|rg|sed|head|tail|grep)\s/.test(cmd)) score++;
    if (cmd && commands.has(cmd)) score -= 3;
    if (cmd) commands.add(cmd);
    return { row, written, names, stores, score, wait };
  });
  return scripts.map(({ row, written, names, stores, score, wait }, index) => {
    const value = score + (reused.has(index) ? 4 : 0);
    return {
      row, priority: value + index / 3, wait, stores: [...stores],
      files: [...names].filter(file => written.has(file) || (owners.get(file) === index && repeated.has(file))),
      ceiling: value >= 12 ? 512 : value >= 8 ? 256 : value >= 4 ? 128 : 64,
    };
  });
}

export function budgetScriptHistory(lines: ScriptRow[], room: number, rowCost: (line: string) => number, encoding: Encoding) {
  const scripts = lines.filter((row): row is ScriptRow & { script: Script } => !!row.script);
  for (let end = scripts.length; end > 0; end -= WINDOW) {
    const rows = scripts.slice(Math.max(0, end - WINDOW), end);
    const facts = analyze(rows);
    const price = (code: string) => code ? encoding.countText(JSON.stringify({ code })) - 1 : 0;
    let baseline = 0;
    const plans = facts.map(({ row, priority, ceiling, stores, files, wait }) => {
      const { raw, preview, summary, failed, running, inputFile } = row.script;
      const safe = failed || running || !summary;
      const original = price(preview);
      baseline += original;
      const entry: { input: Record<string, JsonValue> } = JSON.parse(row.line);
      const oldCost = rowCost(row.line);
      const variant = (code: string, extract: 'all' | 'keys' | 'none' = 'all') => {
        const store = extract !== 'none' ? stores.filter(key => !mentions(summary, key) && !code.includes(JSON.stringify(key))
          && !code.includes("'" + key + "'")) : [];
        const names = extract === 'all' ? files.filter(file => !mentions(summary, file) && !mentions(code, file)) : [];
        if (code === preview && !store.length && !names.length) return { code, line: row.line, cost: original };
        const hints = { ...store.length && { store }, ...names.length && { files: names } };
        const line = JSON.stringify({ ...entry, input: { ...entry.input, code: code || undefined },
          ...code !== preview && { input_file: inputFile }, ...hints });
        const fields = (code === preview ? original : price(code)) + (store.length || names.length ? encoding.countText(JSON.stringify(hints)) : 0);
        const cost = Math.max(fields, original + rowCost(line) - oldCost);
        return { code, line, cost };
      };
      const omit = !safe && wait ? variant('') : undefined;
      const chosen = omit && omit.cost <= original ? omit : variant(preview);
      return { row, raw, original, priority, ceiling, variant, chosen, adjustable: !safe && !wait && preview !== raw };
    });
    const allowance = Math.min(room, Math.floor(baseline * 0.04));
    let left = baseline + allowance - plans.reduce((total, p) => total + p.chosen.cost, 0);
    const order = plans.filter(p => p.adjustable).sort((a, b) => a.priority - b.priority);
    for (const bytes of [96, 64, 0]) {
      for (const plan of order) {
        if (left >= 0) break;
        const reduced = plan.variant(bytes ? excerpt(plan.raw, bytes) : '');
        if (reduced.cost >= plan.chosen.cost) continue;
        left += plan.chosen.cost - reduced.cost;
        plan.chosen = reduced;
      }
    }
    for (const extract of ['keys', 'none'] as const) {
      for (const plan of plans) {
        if (left >= 0) break;
        const code = extract === 'none' && plan.chosen.cost > plan.original ? plan.row.script.preview : plan.chosen.code;
        const reduced = plan.variant(code, extract);
        left += plan.chosen.cost - reduced.cost;
        plan.chosen = reduced;
      }
    }

    const upgrades = [];
    for (const plan of order) {
      if (left <= 0) break;
      const base = plan.chosen;
      for (let limit = 64; limit <= plan.ceiling; limit *= 2) {
        const code = scriptExcerpt(plan.raw, limit, encoding);
        if (code.length <= base.code.length) continue;
        const choice = plan.variant(code);
        const extra = choice.cost - base.cost;
        if (extra > left) break;
        const rank = Math.max(1, plan.priority) / Math.sqrt(Math.max(1, extra));
        upgrades.push({ plan, choice, rank });
        if (code === plan.raw) break;
      }
    }
    upgrades.sort((a, b) => b.rank - a.rank || b.plan.priority - a.plan.priority);
    for (const { plan, choice } of upgrades) {
      const extra = choice.cost - plan.chosen.cost;
      if (extra > left || choice.code.length <= plan.chosen.code.length) continue;
      left -= extra;
      plan.chosen = choice;
    }

    for (const { row, chosen, original } of plans) {
      row.line = chosen.line;
      room -= chosen.cost - original;
    }
  }
}
