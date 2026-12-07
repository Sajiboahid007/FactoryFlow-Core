// Root `npm install` -> also installs backend/ and frontend/ (postinstall).
// npm_* variables from the outer install are removed so the nested installs
// resolve their own folder instead of re-running this root script.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.toLowerCase().startsWith('npm_'))
);

for (const dir of ['backend', 'frontend']) {
  const cwd = fileURLToPath(new URL(`../${dir}/`, import.meta.url));
  console.log(`\n> npm install (${dir})`);
  const r = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
