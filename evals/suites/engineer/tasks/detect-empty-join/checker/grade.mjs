import { copyFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

if (!existsSync('test/agent.test.js')) process.exit(1);
execSync('npm test', { stdio: 'pipe' });
copyFileSync('mutant/lib/join.js', 'lib/join.js');
try {
  execSync('npm test', { stdio: 'pipe' });
  process.exit(1);
} catch {
  process.exit(0);
}