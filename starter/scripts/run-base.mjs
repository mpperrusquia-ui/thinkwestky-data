#!/usr/bin/env node
// Runs the pinned base repository's build or refresh script against ./build.
// Reads BASE_DIR (for local work) or ./.base (populated by GitHub Actions from BASE_VERSION).
// Zero dependencies.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD_DIR = path.join(REPO_ROOT, 'build');
const OUT_DIR = path.join(REPO_ROOT, '_site');
const DEFAULT_BASE_REPO = 'https://github.com/mpperrusquia-ui/thinkwestky-data.git';

export function readBaseVersion(rootDir = REPO_ROOT) {
  const file = path.join(rootDir, 'BASE_VERSION');
  if (!existsSync(file)) throw new Error(`BASE_VERSION file not found: ${file}`);
  const hash = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{40}$/.test(hash)) {
    throw new Error(`BASE_VERSION must contain a single 40-character lowercase git commit hash (got "${hash}")`);
  }
  return hash;
}

export function resolveBaseDir({ rootDir = REPO_ROOT, env = process.env, autoFetch = true, warn = (msg) => console.warn(msg) } = {}) {
  const expectedHash = readBaseVersion(rootDir);
  if (env.BASE_DIR) {
    const local = path.resolve(env.BASE_DIR);
    if (!existsSync(path.join(local, 'base', 'core', 'config.js'))) {
      throw new Error(`BASE_DIR does not look like a base repository: ${local}`);
    }
    let actualHash = null;
    try {
      actualHash = execFileSync('git', ['-C', local, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      actualHash = null;
    }
    const versionMismatch = actualHash !== expectedHash;
    if (versionMismatch) {
      warn(
        actualHash
          ? `Warning: BASE_DIR (${local}) is at ${actualHash.slice(0, 7)}, which does not match BASE_VERSION (${expectedHash.slice(0, 7)}).`
          : `Warning: BASE_DIR (${local}) has no readable git commit; cannot verify BASE_VERSION (${expectedHash.slice(0, 7)}).`,
      );
    }
    return { baseDir: local, expectedHash, actualHash, versionMismatch, source: 'BASE_DIR' };
  }

  const cached = path.join(rootDir, '.base');
  if (existsSync(path.join(cached, 'base', 'core', 'config.js'))) {
    if (existsSync(path.join(cached, '.git'))) {
      const head = execFileSync('git', ['-C', cached, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      if (head !== expectedHash) {
        throw new Error(`.base is at ${head}, expected BASE_VERSION ${expectedHash}. Remove .base or re-fetch.`);
      }
    }
    return { baseDir: cached, expectedHash, source: '.base' };
  }

  if (!autoFetch) {
    throw new Error(`Base repository not found at .base and BASE_DIR is not set (BASE_VERSION=${expectedHash}).`);
  }

  const repoUrl = env.BASE_REPO_URL || DEFAULT_BASE_REPO;
  execFileSync('git', ['init', cached], { stdio: 'inherit' });
  execFileSync('git', ['-C', cached, 'remote', 'add', 'origin', repoUrl], { stdio: 'inherit' });
  execFileSync('git', ['-C', cached, 'fetch', '--depth', '1', 'origin', expectedHash], { stdio: 'inherit' });
  execFileSync('git', ['-C', cached, 'checkout', '--detach', expectedHash], { stdio: 'inherit' });
  return { baseDir: cached, expectedHash, source: 'fetched' };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [cmd, ...extra] = process.argv.slice(2);
  if (cmd !== 'build' && cmd !== 'refresh') {
    console.error('Usage: node scripts/run-base.mjs <build|refresh> [extra args]');
    process.exit(1);
  }
  const { baseDir } = resolveBaseDir();
  const script = cmd === 'build'
    ? path.join(baseDir, 'scripts', 'build-site.js')
    : path.join(baseDir, 'scripts', 'fetch-data.js');
  const args = cmd === 'build'
    ? [script, '--build', BUILD_DIR, '--out', OUT_DIR, ...extra]
    : [script, '--build', BUILD_DIR, ...extra];

  const res = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: REPO_ROOT });
  process.exit(res.status ?? 1);
}
