import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { Application, Request, ErrorRequestHandler } from '../shared/http-contracts.js';
import type { SettingsDocument } from '../settings/settings-helpers.js';
import type { createSettingsNormalizationRuntime } from '../settings/settings-normalization-runtime.js';
import type { createProjectDirectoryRuntime } from './project-directory-runtime.js';
import { createProjectIdFromPath } from './project-id.js';
import { getConversationVcs, resolvePrimaryWorktreeRoot } from '../git/service.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';

interface Options {
  readSettings(): Promise<SettingsDocument>;
  projects: ReturnType<typeof createSettingsNormalizationRuntime>['sanitizeProjects'];
  resolveDirectory: ReturnType<typeof createProjectDirectoryRuntime>['resolveProjectDirectory'];
}

export function registerConversationEnvironmentRoutes(app: Application, options: Options) {
  const root = '/api/conversation-runtime';
  const directory = async (req: Request) => {
    const requested = z.string().optional().parse(req.query.directory);
    const settings = await options.readSettings();
    const projects = options.projects(settings.projects) ?? [];
    const result = await options.resolveDirectory({ query: { directory: requested ?? (!settings.lastDirectory && projects.length === 0 ? os.homedir() : undefined) } });
    if (!result.directory) throw new OpenChamberControlError(result.error ?? 'Directory is unavailable', 400);
    return { folder: result.directory, projects };
  };
  app.get(`${root}/home`, (_req, res) => res.json(os.homedir()));
  app.get(`${root}/location`, async (req, res) => {
    const { folder, projects } = await directory(req);
    const ordered = projects.toSorted((a, b) => b.path.length - a.path.length);
    const projectFor = (directory: string) => ordered.find(project => {
      const relative = path.relative(project.path, directory);
      return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    });
    const selected = projectFor(folder);
    const projectDirectory = selected?.path ?? (await resolvePrimaryWorktreeRoot(folder)).root;
    const canonical = await fs.realpath(projectDirectory);
    const project = selected ?? projectFor(canonical);
    const projectRoot = project?.path ?? projectDirectory;
    res.json({ directory: folder, project: { id: project?.id ?? createProjectIdFromPath(canonical), directory: projectRoot, canonical: await fs.realpath(projectRoot) } });
  });
  app.get(`${root}/projects`, async (_req, res) => {
    const projects = options.projects((await options.readSettings()).projects) ?? [];
    res.json(projects.map(project => ({ id: project.id, worktree: project.path,
      ...project.label && { name: project.label },
      time: { created: project.addedAt ?? 0, updated: project.lastOpenedAt ?? project.addedAt ?? 0 }, sandboxes: [],
    })));
  });
  app.get(`${root}/vcs`, async (req, res) => {
    const { folder } = await directory(req);
    res.json(await getConversationVcs(folder));
  });
  const failure: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = error instanceof OpenChamberControlError ? error.statusCode : error instanceof z.ZodError ? 400 : 500;
    res.status(status).json({ error: error instanceof Error ? error.message : 'Could not read the conversation environment' });
  };
  app.use(root, failure);
}
