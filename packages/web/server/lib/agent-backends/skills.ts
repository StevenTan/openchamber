import fs from 'node:fs/promises';
import path from 'node:path';
import { discoverSkills, type ParsedSkillFiles } from '../opencode/skills.js';
import type { SkillDiscoveryOptions } from '../opencode/skill-files.js';
import { readConfig } from '../opencode/config-files.js';
import { normalizePermissionRules, readGlobalPermissionRules } from '../opencode/config-v2.js';
import { isRecord } from '../shared/guards.js';
import { Wildcard } from '../agent-code-mode/src/vendor/wildcard.js';
import type { ConversationSkills } from '@openchamber/sdk/conversations/http';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { z } from 'zod';
import type { Application, ExpressFactory, Request, NextFunction, Response } from '../shared/http-contracts.js';

export async function listConversationSkills(directory: string, additionalDirectories: readonly string[] = [], options: Pick<SkillDiscoveryOptions, 'defaultDirectory' | 'excludedFile'> = {}) {
  const parsedFiles: ParsedSkillFiles = new Map();
  const skills = await discoverSkills(directory, { parsedFiles, additionalDirectories, ...options });
  const config = readConfig(directory);
  const rules = [...readGlobalPermissionRules(config),
    ...normalizePermissionRules(isRecord(config.experimental) ? config.experimental.policies : undefined),
    ...normalizePermissionRules(config.policies)];
  return skills.map(skill => {
    const frontmatter = parsedFiles.get(skill.path)?.frontmatter;
    const enabled = rules.findLast(rule => rule.action === 'integration.use'
      ? Wildcard.match(`skill:${skill.name}`, rule.resource)
      : Wildcard.match('skill', rule.action.replace(/\.use$/, '')) && Wildcard.match(skill.name, rule.resource))?.effect !== 'deny';
    return { ...skill, id: skill.name, enabled, autoinvoke: !(isRecord(frontmatter) && frontmatter['disable-model-invocation'] === true) };
  });
}

export function conversationSkillGuidance(skills: Awaited<ReturnType<typeof listConversationSkills>>) {
  const roots = new Map<string, typeof skills>();
  for (const skill of skills) {
    if (!skill.enabled || !skill.autoinvoke) continue;
    const root = path.dirname(path.dirname(skill.path));
    const group = roots.get(root);
    if (group) group.push(skill);
    else roots.set(root, [skill]);
  }
  const catalog: Record<string, string[][]> = {};
  for (const [root, group] of roots) {
    for (const { name, description, path: file } of group) {
      if (group.length > 1 && file === path.join(root, name, 'SKILL.md')) {
        (catalog[root] ??= []).push([name, description]);
      } else {
        (catalog.files ??= []).push([name, description, file]);
      }
    }
  }
  return [
    'Use skills named by the user or matching the task. Read SKILL.md with a shell command unless already attached. Follow it and resolve references relative to its directory.',
    'Available skills by absolute root. Each [name,description] means <root>/<name>/SKILL.md. Under "files" use [name,description,absolute path] directly.',
    JSON.stringify(catalog),
  ].join('\n');
}

export function resolveConversationSkills(skills: Awaited<ReturnType<typeof listConversationSkills>>, names: readonly string[]): ConversationSkills {
  const attached = [...new Set(names)].flatMap(name => {
    const skill = skills.find(skill => skill.name === name);
    return skill ? [{ id: skill.id, name }] : [];
  });
  return { attached, unresolved: names.filter(name => !attached.some(skill => skill.name === name)) };
}

export async function readConversationSkills(skills: Awaited<ReturnType<typeof listConversationSkills>>, selected: readonly { id: string }[]) {
  return Promise.all(selected.map(async ({ id }) => {
    const skill = skills.find(skill => skill.id === id);
    if (!skill) throw new OpenChamberControlError(`Skill not found: ${id}`, 400);
    return { text: `Skill: ${skill.name}\nSkill directory: ${path.dirname(skill.path)}\nSKILL.md: ${skill.path}\n\n${await fs.readFile(skill.path, 'utf8')}` };
  }));
}

export function registerSkillCatalogRoute(app: Application, express: Pick<ExpressFactory, 'json'>, options: {
  authorize(request: Pick<Request, 'socket' | 'headers'>): boolean;
  listSkills(directory: string): ReturnType<typeof listConversationSkills>;
}) {
  const input = z.object({ directory: z.string(), rules: z.array(z.object({ action: z.string(), resource: z.string(), effect: z.enum(['allow', 'deny', 'ask']) })) });
  app.post('/api/openchamber/skills', express.json({ limit: '1mb' }), async (req: Request, res: Response, next: NextFunction) => {
    if (!options.authorize(req)) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const { directory, rules } = input.parse(req.body);
      const skills = await options.listSkills(directory);
      const permitted = skills.filter(skill => skill.enabled && skill.autoinvoke &&
        rules.findLast(rule => Wildcard.match('skill', rule.action) && Wildcard.match(skill.id, rule.resource))?.effect !== 'deny');
      res.json({
        text: conversationSkillGuidance(permitted),
        skills: permitted.map(({ name, description, path }) => ({ name, description, path })),
      });
    } catch (error) { next(error); }
  });
}
