import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findWorktreeRoot, getAncestors } from '../opencode/config-files.js';

export async function readProjectRules(directory: string): Promise<Array<{ key: string; text: string }>> {
  const rules: Array<{ key: string; text: string }> = [];
  const globalFile = path.join(os.homedir(), '.gemini', 'GEMINI.md');
  const folders = getAncestors(directory, findWorktreeRoot(directory) ?? directory).reverse();
  const projectFiles = folders.flatMap(folder => ['AGENTS.md', 'GEMINI.md'].map(name => path.join(folder, name)));
  for (const file of new Set([globalFile, ...projectFiles])) {
    let content: string;
    try { content = await fs.readFile(file, 'utf8'); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    const scope = file === globalFile
      ? `Global instructions: ${file}\nApplies to all Antigravity sessions. More specific project instructions take precedence.`
      : `Project instructions: ${file}\nApplies to: ${path.dirname(file)} and its descendants. More specific directory instructions take precedence. Read additional AGENTS.md and GEMINI.md files before working in descendant directories.`;
    rules.push({ key: file, text: `${scope}\n\n${content}` });
  }
  return rules;
}
