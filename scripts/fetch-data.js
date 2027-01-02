#!/usr/bin/env node
// CLI entry point for refreshing a build's data/data.json.
// Defaults to builds/fulton-hickman; override with `--build <dir>` or BUILD_DIR.

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, redactSecrets } from '../base/core/http.js';
import { runRefresh } from '../base/core/refresh.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BUILD_DIR = path.join(ROOT, 'builds', 'fulton-hickman');

export function resolveBuildArg(argv = process.argv.slice(2), env = process.env) {
  const idx = argv.indexOf('--build');
  if (idx !== -1 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  if (env.BUILD_DIR) return path.resolve(env.BUILD_DIR);
  return DEFAULT_BUILD_DIR;
}

async function main() {
  loadDotEnv(ROOT);
  const buildDir = resolveBuildArg();
  const res = await runRefresh({ buildDir });
  if (res.exitCode) process.exit(res.exitCode);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(redactSecrets(err?.stack || err?.message || err));
    process.exit(1);
  });
}
