#!/usr/bin/env node
/**
 * Build script for `Planners-md` CM6 frontend:
 *   - `assets/cm6-editor.bundle.js` (IIFE, `globalThis.DocMdEditor`)
 *   - `assets/cm6-editor.css`
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = dirname(SRC_DIR);
const OUT_DIR = join(ROOT_DIR, 'assets');
const OUT_JS = join(OUT_DIR, 'cm6-editor.bundle.js');
const OUT_CSS = join(OUT_DIR, 'cm6-editor.css');

function resolveBuildNodeModules() {
  const envPath = process.env.CM6_BUILD_NODE_MODULES;
  if (envPath && existsSync(join(envPath, 'esbuild'))) {
    return { nodeModules: resolve(envPath), cleanup: () => {} };
  }
  const localModules = join(SRC_DIR, 'node_modules');
  if (existsSync(join(localModules, 'esbuild'))) {
    return { nodeModules: localModules, cleanup: () => {} };
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'planners-md-cm6-'));
  copyFileSync(join(SRC_DIR, 'package.json'), join(tempDir, 'package.json'));
  const res = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: tempDir,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    rmSync(tempDir, { recursive: true, force: true });
    throw Error(`npm install failed (exit ${res.status})`);
  }
  return {
    nodeModules: join(tempDir, 'node_modules'),
    cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
  };
}

async function main() {
  const { nodeModules, cleanup } = resolveBuildNodeModules();
  try {
    const esbuildEntry = join(nodeModules, 'esbuild', 'lib', 'main.js');
    const esbuild = (await import(pathToFileURL(esbuildEntry).href)).default;

    await esbuild.build({
      entryPoints: [join(SRC_DIR, 'index.js')],
      outfile: OUT_JS,
      bundle: true,
      format: 'iife',
      globalName: 'DocMdEditor',
      platform: 'browser',
      target: ['es2020'],
      minify: true,
      legalComments: 'none',
      nodePaths: [nodeModules],
      define: {
        'process.env.NODE_ENV': '"production"',
      },
    });

    const css = readFileSync(join(SRC_DIR, 'cm6-editor.css'), 'utf8');
    writeFileSync(OUT_CSS, css, 'utf8');

    execFileSync(process.execPath, ['--check', OUT_JS], { stdio: 'pipe' });
    const jsBytes = statSync(OUT_JS).size;
    const cssBytes = statSync(OUT_CSS).size;
    console.log(`Built cm6-editor.bundle.js (${(jsBytes / 1024).toFixed(1)} KiB) + cm6-editor.css (${(cssBytes / 1024).toFixed(1)} KiB)`);
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
