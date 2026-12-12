import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runNodeBin } from './npm-run.mjs';

const root = resolve(import.meta.dirname, '..');
const capCli = join(root, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor');
if (!existsSync(capCli)) throw new Error(`The Capacitor CLI is missing at ${capCli}. Run npm ci.`);
runNodeBin(capCli, ['open', 'android'], { cwd: join(root, 'apps', 'web') });
