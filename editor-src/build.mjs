#!/usr/bin/env node
/**
 * Offline single-file build script for `Planners-note` ProseMirror/TipTap frontend:
 *   - `assets/editor.bundle.js` (IIFE, `globalThis.DocMdEditor`)
 *   - `assets/editor.css`
 *   - `assets/mermaid.bundle.js` (IIFE, `globalThis.PlannersMermaid`)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = dirname(SRC_DIR);
const OUT_DIR = join(ROOT_DIR, 'assets');
const OUT_JS = join(OUT_DIR, 'editor.bundle.js');
const OUT_CSS = join(OUT_DIR, 'editor.css');
const OUT_MERMAID = join(OUT_DIR, 'mermaid.bundle.js');

function resolveBuildNodeModules() {
  const envPath = process.env.EDITOR_BUILD_NODE_MODULES;
  if (envPath && existsSync(join(envPath, 'esbuild'))) {
    return { nodeModules: resolve(envPath), cleanup: () => {} };
  }
  const localModules = join(SRC_DIR, 'node_modules');
  if (existsSync(join(localModules, 'esbuild'))) {
    return { nodeModules: localModules, cleanup: () => {} };
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'planners-note-pm-'));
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

    if (existsSync(join(SRC_DIR, 'mermaid-entry.js'))) {
      await esbuild.build({
        entryPoints: [join(SRC_DIR, 'mermaid-entry.js')],
        outfile: OUT_MERMAID,
        bundle: true,
        format: 'iife',
        globalName: 'PlannersMermaid',
        platform: 'browser',
        target: ['es2020'],
        minify: true,
        legalComments: 'none',
        nodePaths: [nodeModules],
        define: {
          'process.env.NODE_ENV': '"production"',
        },
      });
    }

    const cssSrc = join(SRC_DIR, 'editor.css');
    if (existsSync(cssSrc)) {
      const css = readFileSync(cssSrc, 'utf8');
      writeFileSync(OUT_CSS, css, 'utf8');
    }

    execFileSync(process.execPath, ['--check', OUT_JS], { stdio: 'pipe' });
    if (existsSync(OUT_MERMAID)) {
      execFileSync(process.execPath, ['--check', OUT_MERMAID], { stdio: 'pipe' });
    }
    const jsBytes = statSync(OUT_JS).size;
    const cssBytes = existsSync(OUT_CSS) ? statSync(OUT_CSS).size : 0;
    const mmdBytes = existsSync(OUT_MERMAID) ? statSync(OUT_MERMAID).size : 0;
    console.log(
      `Built editor.bundle.js (${(jsBytes / 1024).toFixed(1)} KiB) + editor.css (${(cssBytes / 1024).toFixed(1)} KiB) + mermaid.bundle.js (${(mmdBytes / 1024).toFixed(1)} KiB)`,
    );
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
