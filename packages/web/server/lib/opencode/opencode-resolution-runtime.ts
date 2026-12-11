import { isString } from '../shared/object-guards.js';
import type { OpenCodeEnvState, createOpenCodeEnvRuntime } from './env-runtime.js';
import path from 'node:path';

export type OpenCodeResolutionDependencies = Pick<ReturnType<typeof createOpenCodeEnvRuntime>,
  'resolveOpencodeCliPath' | 'applyOpencodeBinaryFromSettings' | 'ensureOpencodeCliEnv' | 'resolveManagedOpenCodeLaunchSpec'> & {
  path: Pick<typeof path, 'dirname'>;
  getResolvedState: () => OpenCodeEnvState;
  setResolvedOpencodeBinarySource: (source: OpenCodeEnvState['resolvedOpencodeBinarySource']) => void;
};

export const createOpenCodeResolutionRuntime = (dependencies: OpenCodeResolutionDependencies) => {
  const {
    path,
    resolveOpencodeCliPath,
    applyOpencodeBinaryFromSettings,
    ensureOpencodeCliEnv,
    resolveManagedOpenCodeLaunchSpec,
    getResolvedState,
    setResolvedOpencodeBinarySource,
  } = dependencies;

  const getOpenCodeResolutionSnapshot = async (settings: { opencodeBinary?: unknown } | null) => {
    const configured = isString(settings?.opencodeBinary) ? settings.opencodeBinary : null;

    const { resolvedOpencodeBinarySource: previousSource } = getResolvedState();
    const detectedNow = resolveOpencodeCliPath();
    const { resolvedOpencodeBinarySource: rawDetectedSourceNow } = getResolvedState();
    setResolvedOpencodeBinarySource(previousSource);

    await applyOpencodeBinaryFromSettings();
    ensureOpencodeCliEnv();

    const {
      resolvedOpencodeBinary,
      resolvedOpencodeBinarySource,
      useWslForOpencode,
      resolvedWslBinary,
      resolvedWslOpencodePath,
      resolvedWslDistro,
      resolvedNodeBinary,
      resolvedBunBinary,
    } = getResolvedState();

    const resolved = resolvedOpencodeBinary || null;
    const source = resolvedOpencodeBinarySource || null;
    const detectedSourceNow =
      detectedNow &&
      resolved &&
      detectedNow === resolved &&
      rawDetectedSourceNow === 'env' &&
      source &&
      source !== 'env'
        ? source
        : rawDetectedSourceNow;
    const launchSpec = resolved && !useWslForOpencode
      ? resolveManagedOpenCodeLaunchSpec(resolved)
      : null;

    return {
      configured,
      resolved,
      resolvedDir: resolved ? path.dirname(resolved) : null,
      source,
      detectedNow,
      detectedSourceNow,
      launchBinary: launchSpec?.binary || null,
      launchArgs: launchSpec?.args || [],
      launchWrapperType: launchSpec?.wrapperType || null,
      viaWsl: useWslForOpencode,
      wslBinary: resolvedWslBinary || null,
      wslPath: resolvedWslOpencodePath || null,
      wslDistro: resolvedWslDistro || null,
      node: resolvedNodeBinary || null,
      bun: resolvedBunBinary || null,
    };
  };

  return {
    getOpenCodeResolutionSnapshot,
  };
};

export const resolveBundledOpenCodeBinary = (env: NodeJS.ProcessEnv, state: OpenCodeEnvState, clearWsl: () => void) => {
  const binary = env.OPENCHAMBER_BUNDLED_OPENCODE_BIN;
  if (!binary) return null;
  clearWsl();
  state.resolvedOpencodeBinarySource = 'bundled';
  return binary;
};

export const activateResolvedOpenCodeBinary = (
  binary: string,
  state: OpenCodeEnvState,
  env: NodeJS.ProcessEnv,
  prependToPath: (directory: string) => void,
  ensureRuntime: (binary: string) => void,
) => {
  if (state.resolvedOpencodeBinarySource !== 'bundled') {
    env.OPENCODE_BINARY = binary;
    prependToPath(path.dirname(binary));
  }
  ensureRuntime(binary);
  state.resolvedOpencodeBinary = binary;
  state.resolvedOpencodeBinarySource = state.resolvedOpencodeBinarySource || 'unknown';
  console.log(`Resolved opencode CLI: ${binary}`);
  return binary;
};
