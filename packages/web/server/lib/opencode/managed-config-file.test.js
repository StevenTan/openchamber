import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createManagedConfigRuntime, MANAGED_CONFIG_FILE_NAME } from './managed-config-file.js';

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

const DENIAL = { action: 'integration.use', resource: 'plugin:leakshield', effect: 'deny' };
const searchDirectory = (root) => path.join(root, 'agent-search', 'openchamber-search-tool');
const fileDirectory = (root) => path.join(root, 'agent-file', 'openchamber-file-tools');
const questionDirectory = (root) => path.join(root, 'agent-question', 'openchamber-question-tool');
const turnDiffDirectory = (root) => path.join(root, 'turn-diffs', 'openchamber-turn-diffs');
const quotaUsageDirectory = (root) => path.join(root, 'openchamber-quota-usage');
const codeModeDirectory = (root) => path.join(root, 'agent-code-mode', 'openchamber-code-mode');
const workspaceDirectory = (root) => path.join(root, 'workspace-dependencies', 'openchamber-workspace-dependencies');
const codexAgentDirectory = (root) => path.join(root, 'codex-agent', 'openchamber-codex-agent');
const commandDirectory = (dataDir) => path.join(dataDir, 'agent-tool', 'openchamber-command-tool');

const createHarness = async ({ builtinSkillsDir, settings = {}, env = {}, listExtensionSkillDirectories, listExtensionPluginDirectories, openchamberVersion, readPluginDenials } = {}) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-managed-config-'));
  temporaryDirectories.push(dataDir);
  const agentToolRuntime = {
    configureTools: flags => flags,
    pluginDirectory: path.join(dataDir, 'agent-tool', 'openchamber-agent-tool'),
    materializePlugin: vi.fn(async (flags) => {
      await fs.mkdir(agentToolRuntime.pluginDirectory, { recursive: true });
      await fs.writeFile(path.join(agentToolRuntime.pluginDirectory, 'flags.json'), JSON.stringify(flags));
      return agentToolRuntime.pluginDirectory;
    }),
    createChildEnv: vi.fn(() => ({
      OPENCHAMBER_AGENT_TOOL_URL: 'http://127.0.0.1:3901/api/openchamber/agent-tool',
      OPENCHAMBER_AGENT_TOOL_TOKEN: 'token',
    })),
    materializeSearchPlugin: vi.fn(async () => {
      await fs.mkdir(searchDirectory(dataDir), { recursive: true });
      return searchDirectory(dataDir);
    }),
    materializeQuestionPlugin: vi.fn(async () => {
      await fs.mkdir(questionDirectory(dataDir), { recursive: true });
      return questionDirectory(dataDir);
    }),
    materializeCommandPlugin: vi.fn(async () => {
      await fs.mkdir(commandDirectory(dataDir), { recursive: true });
      return commandDirectory(dataDir);
    }),
  };
  const titleDirectory = path.join(dataDir, 'session-title', 'openchamber-session-title');
  const current = { settings };
  const runtime = createManagedConfigRuntime({
    fsPromises: fs,
    path,
    instanceDir: dataDir,
    builtinSkillsDir: builtinSkillsDir ?? path.join(dataDir, 'builtin-skills'),
    env,
    agentToolRuntime,
    readSettings: () => current.settings,
    listExtensionSkillDirectories,
    listExtensionPluginDirectories,
    openchamberVersion,
    readPluginDenials,
  });
  const readConfigFile = async () => JSON.parse(await fs.readFile(path.join(dataDir, MANAGED_CONFIG_FILE_NAME), 'utf8'));
  return { dataDir, runtime, agentToolRuntime, current, readConfigFile, titleDirectory };
};

describe('managed OpenCode config file', () => {
  it('points the child at a config file listing the enabled plugins', async () => {
    const { dataDir, runtime, readConfigFile, titleDirectory } = await createHarness({
      settings: {},
    });

    const childEnv = await runtime.buildManagedChildEnv();

    expect(childEnv.OPENCODE_CONFIG).toBe(path.join(dataDir, MANAGED_CONFIG_FILE_NAME));
    expect(childEnv.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(childEnv.OPENCHAMBER_AGENT_TOOL_TOKEN).toBe('token');
    const roots = runtime.skillDirectories();
    expect(roots).toHaveLength(3);
    for (const [i, name] of ['openchamber-extensions', 'opencode', 'pdf'].entries()) {
      expect((await fs.stat(path.join(roots[i], name, 'SKILL.md'))).isFile()).toBe(true);
    }
    expect(await readConfigFile()).toEqual({
      plugins: ['-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.automation', path.join(dataDir, 'agent-tool', 'openchamber-agent-tool'), titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)],
      skills: runtime.skillDirectories(),
      commands: { 'new-extension': { description: expect.any(String), template: expect.stringContaining(path.join(runtime.skillDirectories()[0], 'openchamber-extensions', 'SKILL.md')) } },
    });
  });

  it('keeps skill paths across server restarts and isolates versioned extension instructions', async () => {
    const builtinSkillsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-builtin-'));
    temporaryDirectories.push(builtinSkillsDir);
    const start = async openchamberVersion => {
      const { runtime } = await createHarness({ builtinSkillsDir, openchamberVersion });
      await runtime.buildManagedChildEnv();
      return [...runtime.skillDirectories(), runtime.opencodeSkillDefaults()];
    };
    const [first, second] = await Promise.all([start('2.1.0'), start('2.1.0')]);
    expect(second).toEqual(first);
    expect(first.every(root => root.startsWith(builtinSkillsDir + path.sep))).toBe(true);
    const updated = await start('2.2.0');
    expect(updated[0]).not.toBe(first[0]);
    expect(updated.slice(1)).toEqual(first.slice(1));
  });

  it('writes the extension-writing skill where OpenCode can scan it, out of the agent\'s own reach', async () => {
    const { dataDir, runtime } = await createHarness({ settings: {} });
    await runtime.buildManagedChildEnv();
    const skill = await fs.readFile(path.join(runtime.skillDirectories()[0], 'openchamber-extensions', 'SKILL.md'), 'utf8');
    expect(skill).toContain('disable-model-invocation: true');
  });

  it('ships the imagegen workflow and references only in OpenCode session defaults', async () => {
    const { dataDir, runtime, readConfigFile } = await createHarness({ settings: {} });
    await runtime.buildManagedChildEnv();
    const defaults = runtime.opencodeSkillDefaults();
    const root = path.join(defaults, 'imagegen');
    const skill = await fs.readFile(path.join(root, 'SKILL.md'), 'utf8');
    expect(skill).toContain('experimental_image_generate');
    expect(skill).toContain('openchamber_image');
    for (const file of ['references/prompting.md', 'references/sample-prompts.md', 'LICENSE.txt']) {
      expect((await fs.stat(path.join(root, file))).size).toBeGreaterThan(0);
    }
    expect(runtime.opencodeSkillDefaults()).toBe(defaults);
    expect(runtime.skillDirectories()).not.toContain(defaults);
    expect((await readConfigFile()).skills).not.toContain(defaults);
  });

  it.each([
    ['2.6.1', '2.6.1', '2.6.1'],
    ['2.6.2-canary.20261105.7', '2.6.2-canary.20261105.7', '2.6.2'],
    ['unknown', 'latest', '0.0.0'],
  ])('pins the extension-writing skill to app %s', async (openchamberVersion, sdkVersion, engineFloor) => {
    const { dataDir, runtime } = await createHarness({ settings: {}, openchamberVersion });
    await runtime.buildManagedChildEnv();
    const skill = await fs.readFile(path.join(runtime.skillDirectories()[0], 'openchamber-extensions', 'SKILL.md'), 'utf8');
    expect(skill).toContain(`bun add @openchamber/sdk@${sdkVersion}\``);
    expect(skill).toContain(`"@openchamber/sdk": "${sdkVersion}"`);
    expect(skill).toContain(`"openchamber": ">=${engineFloor}"`);
    expect(skill).not.toContain('{{');
  });

  it('lists the skill folders of active extensions and leaves them out once none is', async () => {
    const skills = { current: ['/pkg/skills'] };
    const { dataDir, runtime, readConfigFile } = await createHarness({ settings: {}, listExtensionSkillDirectories: async () => skills.current });
    await runtime.buildManagedChildEnv();
    const builtin = runtime.skillDirectories().slice(0, 3);
    expect((await readConfigFile()).skills).toEqual([...builtin, '/pkg/skills']);
    skills.current = [];
    await runtime.refreshManagedConfigFile();
    expect((await readConfigFile()).skills).toEqual(builtin);
  });

  it('lists the plugin folders of active extensions after its own plugins and drops them once none is', async () => {
    const plugins = { current: ['/pkg/plugin'] };
    const { dataDir, runtime, readConfigFile, titleDirectory } = await createHarness({ settings: {}, listExtensionPluginDirectories: async () => plugins.current });
    await runtime.buildManagedChildEnv();
    expect((await readConfigFile()).plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.automation', path.join(dataDir, 'agent-tool', 'openchamber-agent-tool'), titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir), '/pkg/plugin']);
    plugins.current = [];
    await runtime.refreshManagedConfigFile();
    expect((await readConfigFile()).plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.automation', path.join(dataDir, 'agent-tool', 'openchamber-agent-tool'), titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)]);
  });

  it('merges extension plugin folders into OPENCODE_CONFIG_CONTENT when the user owns OPENCODE_CONFIG', async () => {
    const { dataDir, runtime, titleDirectory } = await createHarness({
      settings: {},
      env: { OPENCODE_CONFIG: '/home/user/opencode.json', OPENCODE_CONFIG_CONTENT: '{"plugins":["/pkg/plugin"]}' },
      listExtensionPluginDirectories: async () => ['/pkg/plugin'],
    });
    const childEnv = await runtime.buildManagedChildEnv();
    // The user's own copy of the same folder is not listed twice; ours come after OpenChamber's.
    expect(JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT).plugins).toEqual([
      '-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.automation', path.join(dataDir, 'agent-tool', 'openchamber-agent-tool'), titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir), '/pkg/plugin',
    ]);
  });

  it('runs one read-then-write at a time, so the file ends with the newest catalog', async () => {
    // The first refresh reads a catalog that still lists the plugin and is slow;
    // a pause then triggers a second refresh whose read answers nothing. Written
    // in read order, the stale list would land last and bring the plugin back.
    let release;
    const slowRead = new Promise((resolve) => { release = resolve; });
    const reads = [];
    const { runtime, readConfigFile } = await createHarness({
      settings: {},
      listExtensionPluginDirectories: async () => {
        reads.push(reads.length);
        if (reads.length === 1) { await slowRead; return ['/pkg/plugin']; }
        return [];
      },
    });
    const first = runtime.refreshManagedConfigFile();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = runtime.refreshManagedConfigFile();
    release();
    await Promise.all([first, second]);
    expect((await readConfigFile()).plugins).not.toContain('/pkg/plugin');
    // The joined request ran the read once more rather than writing beside the first.
    expect(reads.length).toBe(2);
  });

  it('materializes every listed plugin directory before naming it', async () => {
    const { runtime, readConfigFile } = await createHarness({ settings: {} });

    await runtime.buildManagedChildEnv();

    for (const directory of (await readConfigFile()).plugins.filter((entry) => !entry.startsWith('-'))) {
      expect((await fs.stat(directory)).isDirectory()).toBe(true);
    }
  });

  it('lists the limit failover plugin only while a fallback model or an account switch is set', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-managed-config-'));
    temporaryDirectories.push(dataDir);
    const failoverDirectory = path.join(dataDir, 'limit-failover', 'openchamber-limit-failover');
    const titleDirectory = path.join(dataDir, 'session-title', 'openchamber-session-title');
    const toolsOff = { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false };
    const current = { settings: toolsOff };
    const runtime = createManagedConfigRuntime({
      fsPromises: fs,
      path,
      instanceDir: dataDir,
      builtinSkillsDir: path.join(dataDir, 'builtin-skills'),
      env: {},
      agentToolRuntime: { configureTools: flags => flags, materializePlugin: vi.fn(), createChildEnv: () => ({}), materializeCommandPlugin: async () => commandDirectory(dataDir), materializeSearchPlugin: async () => searchDirectory(dataDir), materializeQuestionPlugin: async () => questionDirectory(dataDir) },
      limitFailoverRuntime: { materializePlugin: vi.fn(async () => failoverDirectory) },
      readSettings: () => current.settings,
    });
    const readConfig = async () => JSON.parse(await fs.readFile(path.join(dataDir, MANAGED_CONFIG_FILE_NAME), 'utf8'));

    await runtime.buildManagedChildEnv();
    expect((await readConfig()).plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)]);

    current.settings = { ...toolsOff, accountSwitchProviders: ['anthropic'] };
    await runtime.refreshManagedConfigFile();
    expect((await readConfig()).plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', failoverDirectory, titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)]);

    current.settings = { ...toolsOff, fallbackModel: 'openai/gpt-5.6' };
    await runtime.refreshManagedConfigFile();
    expect((await readConfig()).plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', failoverDirectory, titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)]);

    current.settings = { ...toolsOff, accountSwitchProviders: [] };
    await runtime.refreshManagedConfigFile();
    expect((await readConfig()).plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)]);
  });

  it('keeps the callback token in the child env while every tool is off', async () => {
    const { runtime, agentToolRuntime, readConfigFile, titleDirectory, dataDir } = await createHarness({
      settings: { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentMemoryToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false },
    });

    const childEnv = await runtime.buildManagedChildEnv();

    expect(agentToolRuntime.materializePlugin).not.toHaveBeenCalled();
    expect((await readConfigFile()).plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)]);
    // A tool switched on later reaches a process that can already call back.
    expect(childEnv.OPENCHAMBER_AGENT_TOOL_TOKEN).toBe('token');
  });

  it('rewrites the file when a tool is turned off, without a new token', async () => {
    const { dataDir, runtime, current, agentToolRuntime, readConfigFile, titleDirectory } = await createHarness({
      settings: {},
    });
    await runtime.buildManagedChildEnv();

    current.settings = { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false };
    expect(await runtime.refreshManagedConfigFile()).toEqual({ updated: true });

    const { plugins } = await readConfigFile();
    expect(plugins).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)]);
    expect(agentToolRuntime.createChildEnv).toHaveBeenCalledTimes(1);
  });

  it('turns a tool back on without a restart', async () => {
    const { runtime, current, agentToolRuntime, readConfigFile } = await createHarness({
      settings: { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false },
    });
    await runtime.buildManagedChildEnv();

    current.settings = { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: true, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false };
    await runtime.refreshManagedConfigFile();

    expect((await readConfigFile()).plugins).toHaveLength(14);
    expect(agentToolRuntime.materializePlugin).toHaveBeenCalledWith({
      includeControl: false,
      includeSchedule: false,
      includeWeb: true,
      includeMemory: false,
      includeKnowledge: false,
      includeNotify: false,
      includeRender: false,
      includeShare: false,
      includeImage: false,
      includeSecret: false,
      includeUsage: false,
      includeTerminal: false,
    });
  });

  it('offers sharing on the render tool unless enterprise mode has no pinned relay, and rewrites it when that changes', async () => {
    const saved = { mode: process.env.OPENCHAMBER_ENTERPRISE_MODE, relay: process.env.OPENCHAMBER_RELAY_URL };
    try {
      process.env.OPENCHAMBER_ENTERPRISE_MODE = '';
      const { runtime, agentToolRuntime } = await createHarness({ settings: {} });
      await runtime.buildManagedChildEnv();
      expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeRender: true, includeShare: true }));

      process.env.OPENCHAMBER_ENTERPRISE_MODE = '1';
      process.env.OPENCHAMBER_RELAY_URL = '';
      await runtime.refreshManagedConfigFile();
      expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeRender: true, includeShare: false }));

      process.env.OPENCHAMBER_RELAY_URL = 'wss://relay.acme.test/ws';
      await runtime.refreshManagedConfigFile();
      expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeShare: true }));
    } finally {
      process.env.OPENCHAMBER_ENTERPRISE_MODE = saved.mode ?? '';
      process.env.OPENCHAMBER_RELAY_URL = saved.relay ?? '';
    }
  });

  it('injects the image tool only when it is switched on, and then disables OpenCode\'s own', async () => {
    const { runtime, current, agentToolRuntime, readConfigFile } = await createHarness({ settings: {} });

    await runtime.buildManagedChildEnv();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeImage: false }));
    expect((await readConfigFile()).plugins).not.toContain('-opencode.tool.image-generate');

    current.settings = { agentImageToolEnabled: true };
    await runtime.refreshManagedConfigFile();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeImage: true }));
    expect((await readConfigFile()).plugins.slice(0, 4)).toEqual(['-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.image-generate']);
  });

  it("disables OpenCode's own automations while the schedule tool is on", async () => {
    const { runtime, current, readConfigFile } = await createHarness({ settings: {} });

    await runtime.buildManagedChildEnv();
    expect((await readConfigFile()).plugins).toContain('-opencode.tool.automation');

    current.settings = { agentScheduleToolEnabled: false };
    await runtime.refreshManagedConfigFile();
    expect((await readConfigFile()).plugins).not.toContain('-opencode.tool.automation');
  });

  it('injects the knowledge tool by default and leaves it out once switched off', async () => {
    const { runtime, current, agentToolRuntime } = await createHarness({ settings: {} });

    await runtime.buildManagedChildEnv();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeKnowledge: true }));

    current.settings = { agentKnowledgeToolEnabled: false };
    await runtime.refreshManagedConfigFile();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeKnowledge: false }));
  });

  it('injects the schedule tool by default and leaves it out once switched off', async () => {
    const { runtime, current, agentToolRuntime } = await createHarness({ settings: {} });

    await runtime.buildManagedChildEnv();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeSchedule: true }));

    current.settings = { agentScheduleToolEnabled: false };
    await runtime.refreshManagedConfigFile();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeControl: true, includeSchedule: false }));
  });

  it('injects the render tool by default and leaves it out once switched off', async () => {
    const { runtime, current, agentToolRuntime } = await createHarness({ settings: {} });

    await runtime.buildManagedChildEnv();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeRender: true }));

    current.settings = { agentRenderToolEnabled: false };
    await runtime.refreshManagedConfigFile();
    expect(agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeRender: false }));
  });

  it('injects the notify tool only when it is switched on', async () => {
    const { runtime, agentToolRuntime } = await createHarness({
      settings: { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false, agentNotifyToolEnabled: true },
    });

    await runtime.buildManagedChildEnv();

    expect(agentToolRuntime.materializePlugin).toHaveBeenCalledWith({
      includeControl: false,
      includeSchedule: false,
      includeWeb: false,
      includeMemory: false,
      includeKnowledge: false,
      includeNotify: true,
      includeRender: false,
      includeShare: false,
      includeImage: false,
      includeSecret: false,
      includeUsage: false,
      includeTerminal: false,
    });
  });

  it('injects the usage tool only when it is switched on, also as the only tool', async () => {
    const off = await createHarness({ settings: {} });
    await off.runtime.buildManagedChildEnv();
    expect(off.agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeUsage: false }));

    const { runtime, agentToolRuntime } = await createHarness({
      settings: { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false, agentUsageToolEnabled: true },
    });
    await runtime.buildManagedChildEnv();

    expect(agentToolRuntime.materializePlugin).toHaveBeenCalledWith({
      includeControl: false,
      includeSchedule: false,
      includeWeb: false,
      includeMemory: false,
      includeKnowledge: false,
      includeNotify: false,
      includeRender: false,
      includeShare: false,
      includeImage: false,
      includeSecret: false,
      includeUsage: true,
      includeTerminal: false,
    });
  });

  it('injects the terminal tool only when it is switched on, also as the only tool', async () => {
    const off = await createHarness({ settings: {} });
    await off.runtime.buildManagedChildEnv();
    expect(off.agentToolRuntime.materializePlugin).toHaveBeenLastCalledWith(expect.objectContaining({ includeTerminal: false }));

    const { runtime, agentToolRuntime } = await createHarness({
      settings: { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false, agentTerminalToolEnabled: true },
    });
    await runtime.buildManagedChildEnv();

    expect(agentToolRuntime.materializePlugin).toHaveBeenCalledWith(expect.objectContaining({ includeTerminal: true }));
  });

  it('leaves a config file the user owns alone and keeps the restart requirement', async () => {
    const { dataDir, runtime, titleDirectory } = await createHarness({
      settings: {},
      env: { OPENCODE_CONFIG: '/home/user/opencode.json', OPENCODE_CONFIG_CONTENT: '{"model":"test/model"}' },
    });

    const childEnv = await runtime.buildManagedChildEnv();

    expect(childEnv.OPENCODE_CONFIG).toBeUndefined();
    expect(JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT)).toEqual({
      model: 'test/model',
      plugins: ['-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.automation', path.join(dataDir, 'agent-tool', 'openchamber-agent-tool'), titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)],
      skills: runtime.skillDirectories(),
      commands: { 'new-extension': expect.any(Object) },
    });
    await expect(fs.stat(path.join(dataDir, MANAGED_CONFIG_FILE_NAME))).rejects.toThrow();
    expect(await runtime.refreshManagedConfigFile()).toEqual({ updated: false, reason: 'external-config' });
  });

  it('leaves no temp file behind and never publishes a partial list', async () => {
    const { dataDir, runtime } = await createHarness({ settings: {} });

    await runtime.buildManagedChildEnv();
    await runtime.refreshManagedConfigFile();

    const entries = await fs.readdir(dataDir);
    expect(entries.filter((entry) => entry.includes('.tmp-'))).toEqual([]);
    expect(entries).toContain(MANAGED_CONFIG_FILE_NAME);
  });

  it('injects the memory tool only once the user turns it on', async () => {
    const toolsOff = { agentControlToolEnabled: false, agentScheduleToolEnabled: false, agentWebToolEnabled: false, agentKnowledgeToolEnabled: false, agentRenderToolEnabled: false, agentSecretToolEnabled: false };
    const unset = await createHarness({ settings: toolsOff });
    await unset.runtime.buildManagedChildEnv();
    expect(unset.agentToolRuntime.materializePlugin).not.toHaveBeenCalled();

    const on = await createHarness({ settings: { ...toolsOff, agentMemoryToolEnabled: true } });
    await on.runtime.buildManagedChildEnv();
    expect(on.agentToolRuntime.materializePlugin).toHaveBeenCalledWith(expect.objectContaining({ includeMemory: true }));
  });

  it('denies the plugins switched off in OpenChamber, without touching the plugin list', async () => {
    const { runtime, readConfigFile, titleDirectory, agentToolRuntime, dataDir } = await createHarness({
      settings: {},
      readPluginDenials: () => [DENIAL],
    });

    await runtime.buildManagedChildEnv();

    expect(await readConfigFile()).toMatchObject({
      plugins: ['-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.automation', agentToolRuntime.pluginDirectory, titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)],
      policies: [DENIAL],
    });
  });

  it('appends the same denials to OPENCODE_CONFIG_CONTENT', async () => {
    const { runtime, titleDirectory, agentToolRuntime, dataDir } = await createHarness({
      settings: {},
      env: { OPENCODE_CONFIG: '/home/user/opencode.json', OPENCODE_CONFIG_CONTENT: '{"model":"test/model"}' },
      readPluginDenials: () => [DENIAL],
    });

    const childEnv = await runtime.buildManagedChildEnv();

    expect(JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      model: 'test/model',
      plugins: ['-opencode.browser', '-opencode-websearch', '-opencode.skill', '-opencode.tool.automation', agentToolRuntime.pluginDirectory, titleDirectory, codexAgentDirectory(dataDir), commandDirectory(dataDir), searchDirectory(dataDir), questionDirectory(dataDir), fileDirectory(dataDir), turnDiffDirectory(dataDir), quotaUsageDirectory(dataDir), codeModeDirectory(dataDir), workspaceDirectory(dataDir)],
      policies: [DENIAL],
    });
  });
});
