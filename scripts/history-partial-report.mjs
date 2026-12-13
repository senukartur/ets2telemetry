import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {builtinModules, createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

// Build under Node, then load native SQLite only under the pinned Electron runtime.
const root = fileURLToPath(new URL('../', import.meta.url));
const sqlite = path.dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json')).replaceAll('\\', '/');
const directory = mkdtempSync(path.join(tmpdir(), 'history-report-cli-'));
try {
  await build({
    configFile: false, root, logLevel: 'error',
    define: {'import.meta.checkout': JSON.stringify(root)},
    build: {
      outDir: directory, emptyOutDir: false, minify: false,
      lib: {entry: 'scripts/history-partial-report-cli.mjs', formats: ['cjs'], fileName: () => 'report.cjs'},
      rollupOptions: {
        external: ['better-sqlite3', ...builtinModules, ...builtinModules.map(name => `node:${name}`)],
        output: {paths: {'better-sqlite3': sqlite}}
      }
    }
  });
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/run-electron-node.mjs'), path.join(directory, 'report.cjs'), ...process.argv.slice(2)],
    {stdio: 'inherit', windowsHide: true});
  if (result.error) console.error('Unable to launch the history report.');
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(directory, {recursive: true, force: true});
}
