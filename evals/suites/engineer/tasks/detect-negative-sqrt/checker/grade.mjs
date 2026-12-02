import { copyFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

const lib = 'lib/sqrt.js';
const mutant = 'mutant/lib/sqrt.js';
if (!existsSync('test/agent.test.js')) process.exit(1);
execSync('npm test', { stdio: 'pipe' });
copyFileSync(mutant, lib);
try {
  execSync('npm test', { stdio: 'pipe' });
  process.exit(1);
} catch {
  process.exit(0);
}