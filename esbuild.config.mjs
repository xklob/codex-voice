import esbuild from 'esbuild';
import builtins from 'builtin-modules';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const production = process.argv[2] === 'production';

const banner = `/*
codex voice // Obsidian plugin
Copyright (c) 2026 Caleb Ditchfield
*/
`;

function buildStylesCss() {
  const rootDir = process.cwd();
  const srcCssPath = path.join(rootDir, 'src', 'styles.css');
  const outCssPath = path.join(rootDir, 'styles.css');
  const fontPath = path.join(rootDir, 'assets', 'fonts', 'space-grotesk-latin.woff2');

  const srcCss = fs.readFileSync(srcCssPath, 'utf8');
  let fontFaceBlock = '';

  if (fs.existsSync(fontPath)) {
    const fontBase64 = fs.readFileSync(fontPath).toString('base64');
    fontFaceBlock = [
      '/* Space Grotesk — SIL Open Font License 1.1 (see assets/fonts/OFL.txt) */',
      '@font-face {',
      '  font-family: "Space Grotesk";',
      `  src: url("data:font/woff2;base64,${fontBase64}") format("woff2");`,
      '  font-style: normal;',
      '  font-weight: 300 700;',
      '  font-display: swap;',
      '}',
      '',
    ].join('\n');
  }

  fs.writeFileSync(outCssPath, `${fontFaceBlock}${srcCss}`, 'utf8');
}

const externalModules = [
  'obsidian',
  'electron',
  '@codemirror/autocomplete',
  '@codemirror/collab',
  '@codemirror/commands',
  '@codemirror/language',
  '@codemirror/lint',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  '@lezer/common',
  '@lezer/highlight',
  '@lezer/lr',
  ...builtins,
  ...builtins.map((mod) => `node:${mod}`),
];

async function run() {
  buildStylesCss();

  const context = await esbuild.context({
    banner: {
      js: banner,
    },
    entryPoints: ['src/main.ts'],
    bundle: true,
    external: externalModules,
    format: 'cjs',
    target: 'es2022',
    platform: 'node',
    logLevel: 'info',
    sourcemap: production ? false : 'inline',
    treeShaking: true,
    outfile: 'main.js',
    minify: production,
  });

  if (production) {
    await context.rebuild();
    await context.dispose();
  } else {
    await context.watch();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
