import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function runSuite(name) {
  const child = spawn(`npm run ${name}`, { shell: true, stdio: 'inherit' });
  const [code, signal] = await once(child, 'exit');
  if (code !== 0) {
    console.error(`${name} failed (${signal ?? code})`);
    process.exitCode = 1;
  }
}

const suites = process.argv.slice(2);
if (!suites.length || suites.some((name) => !/^test:[a-z0-9:-]+$/.test(name))) {
  throw new Error('Expected one or more test: scripts');
}

if (process.env.PARALLEL_TESTS === '1') {
  await Promise.all(suites.map(runSuite));
} else {
  for (const suite of suites) {
    await runSuite(suite);
    if (process.exitCode) break;
  }
}
