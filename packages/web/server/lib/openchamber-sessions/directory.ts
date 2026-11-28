import path from 'node:path';
import { asNonEmptyString } from '../shared/guards.js';
import { resolvePrimaryWorktreeRoot } from '../git/index.js';
import type { SessionServiceDependencies } from './routes.js';
import type { SessionPayload } from './payload.js';

export type DirectoryResolverOptions = Pick<SessionServiceDependencies, 'readSettingsFromDiskMigrated' | 'sanitizeProjects' | 'validateDirectoryPath' | 'chatsScope'>;

export type ResolvedDirectory =
  | { ok: true; directory: string; projectId?: string; projectPath?: string; chats?: boolean }
  | { ok: false; status?: number; error: string };

export const resolveRequestedDirectory = async ({ payload, readSettingsFromDiskMigrated, sanitizeProjects, validateDirectoryPath, chatsScope }: DirectoryResolverOptions & { payload: SessionPayload }): Promise<ResolvedDirectory> => {
  const projectID = asNonEmptyString(payload?.projectId) || asNonEmptyString(payload?.projectID);
  if (projectID) {
    const settings = await readSettingsFromDiskMigrated();
    const projects = sanitizeProjects(settings?.projects || []);
    const project = projects.find((entry) => entry.id === projectID) || null;
    if (!project?.path) {
      return { ok: false, status: 404, error: 'Project not found' };
    }
    const validated = await validateDirectoryPath(project.path);
    return validated.ok
      ? { ok: true, directory: validated.directory, projectId: projectID, projectPath: project.path }
      : { ok: false, status: 400, error: validated.error || 'Invalid project directory' };
  }

  const directory = asNonEmptyString(payload?.directory);
  const validated = await validateDirectoryPath(directory);
  if (!validated.ok) return { ok: false, status: 400, error: validated.error || 'Invalid directory' };
  if (chatsScope) {
    const chatsRoot = await validateDirectoryPath(chatsScope.root);
    if (chatsRoot.ok) {
      const relative = path.relative(chatsRoot.directory, validated.directory);
      if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        return { ok: true, directory: validated.directory, chats: true };
      }
    }
  }
  const settings = await readSettingsFromDiskMigrated();
  const projects = sanitizeProjects(settings?.projects || []);
  let project = projects.find((entry) => entry.path === validated.directory);
  if (!project && projects.length > 0) {
    const { root } = await resolvePrimaryWorktreeRoot(validated.directory);
    project = projects.find((entry) => entry.path === root);
  }
  const result: Extract<ResolvedDirectory, { ok: true }> = { ok: true, directory: validated.directory };
  if (project) {
    result.projectId = project.id;
    result.projectPath = project.path;
  }
  return result;
};

