import fs from 'node:fs';
import path from 'node:path';

/**
 * Create a cross-platform mock `kiro-cli` binary (`.cmd` on win32, executable
 * wrapper on POSIX) backed by a Node.js script so worker tests pass identically
 * on macOS, Linux, and Windows CI runners.
 */
export function createMockKiroBinary(binDir, jsBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, 'mock-kiro.cjs');
  fs.writeFileSync(scriptPath, `'use strict';\n${jsBody}\n`, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, 'kiro-cli.cmd');
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }

  const shPath = path.join(binDir, 'kiro-cli');
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    { mode: 0o755 },
  );
  return shPath;
}

/**
 * Build isolated env for spawning `node/worker.cjs` with a mock `kiro-cli`
 * across POSIX and Windows.
 */
export function buildMockWorkerEnv(dir, binDir, configDir) {
  const pathSep = path.delimiter;
  const basePath = process.env.PATH || process.env.Path || '';
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: configDir,
    APPDATA: configDir,
    LOCALAPPDATA: configDir,
    PATH: `${binDir}${pathSep}${basePath}`,
  };
  if (process.platform === 'win32') {
    env.Path = env.PATH;
  }
  return env;
}
