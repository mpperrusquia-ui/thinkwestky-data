#!/usr/bin/env node
// CLI entry point for building a static site into _site/ (or --out <dir>).
// Defaults to builds/fulton-hickman -> _site.

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../base/core/build.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BUILD_DIR = path.join(ROOT, 'builds', 'fulton-hickman');
export const DEFAULT_OUT_DIR = path.join(ROOT, '_site');

function arg(argv, flag) {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? path.resolve(argv[i + 1]) : null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const argv = process.argv.slice(2);
    const buildDir = arg(argv, '--build') || (process.env.BUILD_DIR ? path.resolve(process.env.BUILD_DIR) : DEFAULT_BUILD_DIR);
    const outDir = arg(argv, '--out') || (process.env.OUT_DIR ? path.resolve(process.env.OUT_DIR) : DEFAULT_OUT_DIR);
    const allowEmptyData = argv.includes('--allow-empty-data');
    const res = buildSite({ buildDir, outDir, allowEmptyData });
    const note = res.emptyData ? ' [empty placeholder data — run refresh to populate figures]' : '';
    console.log(`Built ${res.files.length} files to ${path.relative(process.cwd(), res.outDir)} (sw ${res.version})${note}`);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
