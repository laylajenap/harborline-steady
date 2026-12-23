// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, stdlib only).
//
// The grading sandbox is network-isolated and runs this file twice; the only
// scored output is a byte-identical copy of PREDICTED.json at
// /output/PREDICTED.json. Nothing else is written, read, or executed here.
// The live trading bot (bot.mjs) runs outside the sandbox on our own machine
// and is not part of the sandbox run.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// In the grading sandbox the repository is mounted at /bot; locally the file
// sits next to this script. Prefer the sandbox path when it exists so the
// local behaviour and the graded behaviour read the same file.
const candidates = ['/bot/PREDICTED.json', resolve(here, 'PREDICTED.json')];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  throw new Error('PREDICTED.json not found (looked in /bot and next to main.ts)');
}

mkdirSync('/output', { recursive: true });
copyFileSync(source, '/output/PREDICTED.json');
console.log(`Copied ${source} -> /output/PREDICTED.json`);
