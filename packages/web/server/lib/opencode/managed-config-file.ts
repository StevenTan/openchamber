import { createHash, randomUUID } from 'node:crypto';
import { appendManagedCommand, appendManagedPolicies, appendManagedPlugin, appendManagedSkills } from './managed-plugin-config.js';
import { isLimitFailoverConfigured } from '../limit-failover/policy.js';
import { isSharingAvailable } from '../share-pages/relay-client.js';
import { materializeSessionTitlePlugin } from './session-title-plugin.js';
import { EXTENSION_AUTHORING_COMMAND, materializeAuthoringSkill } from '../guests/agent-context.js';
import { materializeTurnDiffPlugin } from '../turn-diffs/materialize.js';
import { materializeQuotaUsagePlugin } from '../quota/response-usage.js';
import { materializeCodeModePlugin } from '../agent-code-mode/runtime.js';
import { materializeCodexAgentPlugin } from './codex-agent-plugin.js';
import { materializeWorkspaceDependencies } from '../workspace-dependencies/runtime.js';
import { materializeFilePlugin } from '../agent-file/materialize.js';
import type { createManagedAgentTools } from './managed-agent-tools.js';
import type { LimitFailoverConfigurationInput } from '../limit-failover/policy.js';

export interface ManagedConfigSettings extends LimitFailoverConfigurationInput {
  agentControlToolEnabled?: unknown;
  agentScheduleToolEnabled?: unknown;
  agentWebToolEnabled?: unknown;
  agentMemoryToolEnabled?: unknown;
  agentKnowledgeToolEnabled?: unknown;
  agentNotifyToolEnabled?: unknown;
  agentRenderToolEnabled?: unknown;
  agentImageToolEnabled?: unknown;
  agentSecretToolEnabled?: unknown;
  agentUsageToolEnabled?: unknown;
  agentTerminalToolEnabled?: unknown;
}

export interface ManagedConfigDependencies {
  fsPromises: typeof import('node:fs/promises');
  path: typeof import('node:path');
  instanceDir: string;
  builtinSkillsDir: string;
  env?: NodeJS.ProcessEnv;
  agentToolRuntime?: Pick<ReturnType<typeof createManagedAgentTools>, 'configureTools' | 'materializePlugin' | 'createChildEnv' | 'materializeCommandPlugin' | 'materializeSearchPlugin' | 'materializeQuestionPlugin'> | null;
  limitFailoverRuntime?: { materializePlugin: () => Promise<string> } | null;
  readSettings: () => ManagedConfigSettings | null | Promise<ManagedConfigSettings | null>;
  listExtensionSkillDirectories?: () => Promise<string[]>;
  listExtensionPluginDirectories?: () => Promise<string[]>;
  openchamberVersion?: string;
  readPluginDenials?: () => Array<{ action: string; resource: string; effect: string }>;
}

interface ManagedConfigFile {
  plugins: string[];
  skills: string[];
  commands: Record<string, Awaited<ReturnType<typeof materializeAuthoringSkill>>['command']>;
  policies?: Parameters<typeof appendManagedPolicies>[1];
}

export const MANAGED_CONFIG_FILE_NAME = 'opencode.managed.json';

const DISABLED_BUILTIN_PLUGINS = ['-opencode.browser', '-opencode-websearch', '-opencode.skill'];

const BUILTIN_IMAGE_PLUGIN = '-opencode.tool.image-generate';

const BUILTIN_AUTOMATION_PLUGIN = '-opencode.tool.automation';

export const createManagedConfigRuntime = ({
  fsPromises,
  path,
  instanceDir,
  builtinSkillsDir,
  env = process.env,
  agentToolRuntime = null,
  limitFailoverRuntime = null,
  readSettings,
  listExtensionSkillDirectories = async () => [],
  listExtensionPluginDirectories = async () => [],
  openchamberVersion,
  readPluginDenials = () => [],
}: ManagedConfigDependencies) => {
  const filePath = path.join(instanceDir, MANAGED_CONFIG_FILE_NAME);
  let skillDirectories: string[] = [];
  let opencodeSkillFile: string | undefined;
  let opencodeSkillDefaults: string | undefined;

  const ownsConfigFile = () => (env.OPENCODE_CONFIG ?? '').trim().length === 0;

  const writeConfigFile = async ({ disabled, directories, extensionPlugins, policies, skills, commands }: Awaited<ReturnType<typeof materializeEnabledPlugins>>) => {
    await fsPromises.mkdir(instanceDir, { recursive: true });
    const config: ManagedConfigFile = { plugins: [...disabled, ...directories, ...extensionPlugins], skills, commands };
    if (policies.length > 0) config.policies = policies;
    const text = `${JSON.stringify(config, null, 2)}\n`;
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await fsPromises.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
      await fsPromises.rename(tmp, filePath);
    } catch (error) {
      await fsPromises.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  };

  // Include reference files in the identity so two builds can run side by side.
  const publishSkill = async (name: string, files: Record<string, string>) => {
    const digest = createHash('sha256').update(JSON.stringify([name, files])).digest('hex').slice(0, 24);
    const root = path.join(builtinSkillsDir, digest);
    for (const [relative, content] of Object.entries(files)) {
      const file = path.join(root, name, relative);
      const existing = await fsPromises.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing === content) continue;
      await fsPromises.mkdir(path.dirname(file), { recursive: true });
      const temporary = file + '.' + randomUUID();
      try {
        await fsPromises.writeFile(temporary, content, { flag: 'wx' });
        await fsPromises.rename(temporary, file);
      } finally {
        await fsPromises.rm(temporary, { force: true });
      }
    }
    return root;
  };

  const materializeEnabledPlugins = async () => {
    const settings = await Promise.resolve(readSettings()).catch(() => null);
    const includeControl = settings?.agentControlToolEnabled !== false;
    const includeSchedule = settings?.agentScheduleToolEnabled !== false;
    const includeWeb = settings?.agentWebToolEnabled !== false;
    const includeMemory = settings?.agentMemoryToolEnabled === true;
    const includeKnowledge = settings?.agentKnowledgeToolEnabled !== false;
    const includeNotify = settings?.agentNotifyToolEnabled === true;
    const includeRender = settings?.agentRenderToolEnabled !== false;
    const includeShare = includeRender && isSharingAvailable();
    const includeImage = settings?.agentImageToolEnabled === true;
    const includeSecret = settings?.agentSecretToolEnabled !== false;
    const includeUsage = settings?.agentUsageToolEnabled === true;
    const includeTerminal = settings?.agentTerminalToolEnabled === true;

    const tools = agentToolRuntime?.configureTools({ includeControl, includeSchedule, includeWeb, includeMemory, includeKnowledge, includeNotify, includeRender, includeShare, includeImage, includeSecret, includeUsage, includeTerminal });

    const directories = [];
    if (agentToolRuntime && tools && (includeControl || includeSchedule || includeWeb || includeMemory || includeKnowledge || includeNotify || includeRender || includeImage || includeSecret || includeUsage || includeTerminal)) {
      directories.push(await agentToolRuntime.materializePlugin(tools));
    }
    if (agentToolRuntime && limitFailoverRuntime && isLimitFailoverConfigured(settings)) {
      directories.push(await limitFailoverRuntime.materializePlugin());
    }
    directories.push(await materializeSessionTitlePlugin({ fsPromises, path, instanceDir }));
    directories.push(await materializeCodexAgentPlugin({ fsPromises, path, instanceDir }));
    if (agentToolRuntime) directories.push(await agentToolRuntime.materializeCommandPlugin());
    if (agentToolRuntime) directories.push(await agentToolRuntime.materializeSearchPlugin());
    if (agentToolRuntime) directories.push(await agentToolRuntime.materializeQuestionPlugin());
    if (agentToolRuntime) directories.push(await materializeFilePlugin(instanceDir));
    directories.push(await materializeTurnDiffPlugin({ fsPromises, path, instanceDir }));
    directories.push(await materializeQuotaUsagePlugin({ fsPromises, instanceDir }));
    if (agentToolRuntime) directories.push(await materializeCodeModePlugin(instanceDir));
    const workspace = await materializeWorkspaceDependencies({ fsPromises, path, instanceDir, env });
    directories.push(workspace.plugin);
    const disabled = [
      ...DISABLED_BUILTIN_PLUGINS,
      ...(includeImage ? [BUILTIN_IMAGE_PLUGIN] : []),
      ...(agentToolRuntime && includeSchedule ? [BUILTIN_AUTOMATION_PLUGIN] : []),
    ];
    const read = (source: string) => fsPromises.readFile(new URL(source, import.meta.url), 'utf8');
    const authoring = await materializeAuthoringSkill(publishSkill, openchamberVersion);
    const opencode = await publishSkill('opencode', { 'SKILL.md': await read('./opencode-skill.txt') });
    const pdf = await publishSkill('pdf', { 'SKILL.md': await read('../workspace-dependencies/pdf-skill.txt') });
    opencodeSkillDefaults = await publishSkill('imagegen', {
      'SKILL.md': await read('./imagegen/skill.txt'),
      'references/prompting.md': await read('./imagegen/prompting.txt'),
      'references/sample-prompts.md': await read('./imagegen/sample-prompts.txt'),
      'LICENSE.txt': await read('./imagegen/LICENSE.txt'),
    });
    opencodeSkillFile = path.join(opencode, 'opencode', 'SKILL.md');
    const skills = [authoring.skillsRoot, opencode, pdf, ...await listExtensionSkillDirectories()];
    skillDirectories = skills;
    const extensionPlugins = await listExtensionPluginDirectories();
    return { disabled, directories, extensionPlugins, policies: readPluginDenials(), skills, commands: { [EXTENSION_AUTHORING_COMMAND]: authoring.command } };
  };

  let writing: Promise<void> | null = null;
  let writeAgain = false;
  const writeLatestConfigFile = () => {
    if (writing) {
      writeAgain = true;
      return writing;
    }
    writing = (async () => {
      do {
        writeAgain = false;
        await writeConfigFile(await materializeEnabledPlugins());
      } while (writeAgain);
    })().finally(() => {
      writing = null;
    });
    return writing;
  };

  const buildManagedChildEnv = async () => {
    const childEnv = agentToolRuntime ? agentToolRuntime.createChildEnv() : {};
    if (ownsConfigFile()) {
      await writeLatestConfigFile();
      return { ...childEnv, OPENCODE_CONFIG: filePath };
    }
    const enabled = await materializeEnabledPlugins();
    let content = env.OPENCODE_CONFIG_CONTENT;
    for (const directory of [...enabled.disabled, ...enabled.directories, ...enabled.extensionPlugins]) {
      content = appendManagedPlugin(content, directory, 'managed plugin');
    }
    if (enabled.policies.length > 0) content = appendManagedPolicies(content, enabled.policies);
    content = appendManagedSkills(content, enabled.skills);
    for (const [name, command] of Object.entries(enabled.commands)) content = appendManagedCommand(content, name, command);
    return { ...childEnv, OPENCODE_CONFIG_CONTENT: content };
  };

  const refreshManagedConfigFile = async () => {
    if (!ownsConfigFile()) return { updated: false, reason: 'external-config' };
    await writeLatestConfigFile();
    return { updated: true };
  };

  return {
    filePath,
    ownsConfigFile,
    buildManagedChildEnv,
    refreshManagedConfigFile,
    skillDirectories: () => skillDirectories,
    opencodeSkillFile: () => opencodeSkillFile,
    opencodeSkillDefaults: () => opencodeSkillDefaults,
  };
};
