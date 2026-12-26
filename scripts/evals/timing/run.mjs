import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function score(label, source) {
  const dir = mkdtempSync(join(tmpdir(), 'camera-timing-'));
  try {
    copyFileSync(new URL('./score.mjs', import.meta.url), join(dir, 'score.mjs'));
    copyFileSync(source, join(dir, 'candidate.mjs'));
    const report = execFileSync(process.execPath, ['score.mjs'], {
      cwd: dir, env: { HOME: dir }, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    });
    const { total, failures } = JSON.parse(report);
    console.log(`${label}: ${total - failures.length}/${total} scenarios`);
    for (const { label, reason } of failures) {
      console.log('  Missed', label, '-', reason.replace(/\s+/g, ' ').trim());
    }
    return failures.map(({ label }) => label);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.length === 3) {
  if (score('candidate', process.argv[2]).length) process.exitCode = 1;
} else if (process.argv.length === 2) {
  const missed = score('baseline', new URL('./baseline.mjs', import.meta.url));
  assert.deepEqual(missed, [
    'reolink / slow start', 'reolink / slow cleanup',
    'c210 / busy', 'c210 / at deadline', 'c210 / early read',
  ]);
  assert.deepEqual(score('reference', new URL('./reference.mjs', import.meta.url)), []);
} else {
  throw new Error('Usage: npm run eval:timing [-- path/to/candidate.mjs]');
}
