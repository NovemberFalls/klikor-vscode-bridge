/**
 * esbuild.js — bundles src/extension.ts into dist/extension.js for packaging.
 *
 * `vscode` is external (supplied by the extension host at runtime); every
 * other dependency (ws, protocol.ts) is bundled in, so the published .vsix
 * needs zero `npm install` on the user's machine.
 */
'use strict';

const esbuild = require('esbuild');

esbuild
  .build({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    outfile: 'dist/extension.js',
    external: ['vscode'],
    platform: 'node',
    target: 'node16',
    format: 'cjs',
    sourcemap: true,
    minify: false,
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
