import { describe, expect, it } from 'bun:test';

import { resolveManagedOpenCodeCwd } from './opencode-cwd.mjs';
import { managedOpenCodeEnvironment } from './managed-opencode.mjs';
import path from 'node:path';

describe('resolveManagedOpenCodeCwd', () => {
  it('defaults managed OpenCode cwd to the user home directory', () => {
    expect(resolveManagedOpenCodeCwd({ env: {}, homedir: () => '/Users/example' })).toBe('/Users/example');
  });

  it('preserves an explicit cwd override', () => {
    expect(resolveManagedOpenCodeCwd({
      env: { OPENCHAMBER_OPENCODE_CWD: '/tmp/opencode-cwd' },
      homedir: () => '/Users/example',
    })).toBe('/tmp/opencode-cwd');
  });

  it('ignores a blank cwd override', () => {
    expect(resolveManagedOpenCodeCwd({
      env: { OPENCHAMBER_OPENCODE_CWD: '   ' },
      homedir: () => '/Users/example',
    })).toBe('/Users/example');
  });
  it('supplies the packaged CLI and workspace cwd together', () => {
    expect(managedOpenCodeEnvironment({ env: {}, homedir: () => '/home/example', packaged: true, resourcesPath: '/app/resources' })).toEqual({
      OPENCHAMBER_OPENCODE_CWD: '/home/example',
      OPENCHAMBER_BUNDLED_OPENCODE_BIN: path.join('/app/resources', 'opencode-cli', process.platform === 'win32' ? 'opencode.exe' : 'opencode'),
    });
  });

  it('leaves development CLI discovery to the host', () => {
    expect(managedOpenCodeEnvironment({ env: {}, homedir: () => '/home/example', packaged: false, resourcesPath: '/app/resources' })).toEqual({
      OPENCHAMBER_OPENCODE_CWD: '/home/example',
    });
  });

});
