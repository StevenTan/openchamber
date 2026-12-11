import path from 'node:path';
import { resolveManagedOpenCodeCwd } from './opencode-cwd.mjs';

export const managedOpenCodeEnvironment = ({ env, homedir, packaged, resourcesPath }) => {
  // OpenCode falls back to its process cwd; app userData would be a separate workspace.
  const values = {
    OPENCHAMBER_OPENCODE_CWD: resolveManagedOpenCodeCwd({ env, homedir }),
  };
  if (packaged) {
    values.OPENCHAMBER_BUNDLED_OPENCODE_BIN = path.join(
      resourcesPath, 'opencode-cli', process.platform === 'win32' ? 'opencode.exe' : 'opencode',
    );
  }
  return values;
};
