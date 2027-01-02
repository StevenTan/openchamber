import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperShellCommand } from '../git/helper-launch.js';
import { turnSummaryPrompt } from './turn-summary-prompt.js';

export async function writeAntigravityProfile(profile: string, sharedProfile: string, dataDir: string) {
  const config = path.join(profile, 'config');
  const baseConfig = path.join(sharedProfile, 'config');
  if (existsSync(baseConfig)) await fs.cp(baseConfig, config, { recursive: true });
  const agentsDirectory = path.join(config, 'agents', 'openchamber');
  await fs.mkdir(agentsDirectory, { recursive: true });
  const prompt = await fs.readFile(new URL('./antigravity-agent-prompt.txt', import.meta.url), 'utf8') + turnSummaryPrompt;
  await fs.writeFile(path.join(agentsDirectory, 'agent.md'), '---\nname: openchamber\ndescription: OpenChamber assistant\nmainAgent: true\nexcludeDefaultComponents: true\ntools: [search_web, generate_image]\ninheritMcp: true\nskills: []\n---\n' + prompt);
  const hooksPath = path.join(config, 'hooks.json');
  const hooks = existsSync(hooksPath) ? JSON.parse(await fs.readFile(hooksPath, 'utf8')) : {};
  const hook = fileURLToPath(new URL('./antigravity-pre-invocation.js', import.meta.url));
  const previewHook = fileURLToPath(new URL('./antigravity-post-tool.js', import.meta.url));
  const invocation = { type: 'command', command: helperShellCommand(hook, [path.join(sharedProfile, 'antigravity-acp', 'conversations')]) };
  hooks.openchamber = {
    PreInvocation: [invocation],
    PreToolUse: [{ matcher: '.*', hooks: [invocation] }],
    PostToolUse: [{
      matcher: '^mcp_openchamber_(commands_exec_command|commands_write_stdin|execute)$',
      hooks: [{ type: 'command', command: helperShellCommand(previewHook, [path.join(dataDir, 'conversations')]) }],
    }],
  };
  await fs.writeFile(hooksPath, JSON.stringify(hooks));
  return config;
}
