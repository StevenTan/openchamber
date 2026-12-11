import { applyProviderEnvAliases } from './provider-env-aliases.js';

const OPENCODE_CLIENT_NAME = 'openchamber';

export const prepareManagedOpenCodeEnv = (env: NodeJS.ProcessEnv, bundled: boolean): NodeJS.ProcessEnv => {
  const result: NodeJS.ProcessEnv = { ...applyProviderEnvAliases(env), OPENCODE_CLIENT: OPENCODE_CLIENT_NAME };
  if (bundled) result.OPENCODE_DISABLE_AUTOUPDATE = 'true';
  return result;
};
