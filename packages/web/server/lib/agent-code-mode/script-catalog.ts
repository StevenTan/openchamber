import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { JsonSchema } from 'effect';
import { hasProperties, isRecord, isString } from '../shared/guards.js';

type Entry = { namespace: string; tool: Tool };

function fieldType(field: JsonSchema.JsonSchema): string {
  if (Array.isArray(field.enum)) return field.enum.map(value => JSON.stringify(value)).join(' | ');
  if (Array.isArray(field.type)) return field.type.join(' | ');
  if (field.type === 'integer') return 'number';
  if (field.type === 'array' && isRecord(field.items) && field.items.type === 'object' && isRecord(field.items.properties)) {
    return `${objectType(field.items).replaceAll('\n', '\n  ')}[]`;
  }
  if (isString(field.type)) return field.type;
  if (field.$ref || (Array.isArray(field.allOf) && field.allOf.some(item => isRecord(item) && item.$ref))) return 'Json';
  return 'unknown';
}

function objectType(schema: JsonSchema.JsonSchema) {
  const fields = Object.entries(schema.properties ?? {}).map(([name, field]) => {
    const key = Array.isArray(schema.required) && schema.required.includes(name) ? name : `${name}?`;
    if (!hasProperties(field)) return `${key}: unknown`;
    const notes = [
      field.type === 'integer' && 'int',
      field.minimum !== undefined && field.minimum !== Number.MIN_SAFE_INTEGER && `min ${field.minimum}`,
      field.maximum !== undefined && field.maximum !== Number.MAX_SAFE_INTEGER && `max ${field.maximum}`,
      field.minLength !== undefined && `minLength ${field.minLength}`,
      field.default !== undefined && `default ${JSON.stringify(field.default)}`,
      field.description,
    ].filter(Boolean).join(' ');
    return `${key}: ${fieldType(field)},${notes ? ` // ${notes}` : ''}`;
  });
  return fields.some(field => field.includes('//')) ? `{\n  ${fields.join('\n  ')}\n}` : `{ ${fields.join(' ')} }`;
}

export function scriptCatalog(entries: Entry[]) {
  const output = entries.find(entry => entry.namespace === 'openchamber_commands' && entry.tool.name === 'exec_command')?.tool.outputSchema;
  const commandResult = output && objectType(output);
  const descriptions = entries.map(({ namespace, tool }) => {
    const path = `tools.${namespace}.${tool.name}`;
    const signature = `${path}(args)`;
    if (namespace === 'request' || (namespace === 'openchamber' && tool.name !== 'control')) return signature;
    if (namespace === 'browser' || namespace === 'openchamber') {
      const action = tool.inputSchema.properties?.action;
      const actions = isRecord(action) && Array.isArray(action.enum) ? action.enum : [];
      return [signature, tool.description?.split('\n')[0], actions.length && `Actions: ${actions.join(', ')}`].filter(Boolean).join(' ');
    }
    const result = tool.outputSchema ? objectType(tool.outputSchema) : 'unknown';
    return [`${path}(args: ${objectType(tool.inputSchema)}): Promise<${result === commandResult ? 'CommandResult' : result}>`, tool.description].join('\n');
  });
  return [
    'TypeScript signatures for JavaScript calls. Pass one object with only the listed keys. See ALL_TOOLS for full schemas.',
    'type Json = string | number | boolean | null | Json[] | { [key: string]: Json }',
    commandResult && `type CommandResult = ${commandResult}`,
    descriptions.join('\n\n'),
  ].filter(Boolean).join('\n');
}
