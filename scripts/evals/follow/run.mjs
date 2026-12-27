import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const camera = new URL('../../../cameras/tapo-c210/', import.meta.url);
const reference = readFileSync(new URL('ptz_tracker.mjs', camera), 'utf8').replaceAll('\r\n', '\n');

// Drop the nearby solution hints along with the two edits in the exercise copy.
function delayOverride(source) {
  const delayed = source.replace(
    /  setManualHwAutoTrack\(enabled\) \{\n(    const myOverrideGen = .*\n)(?:    \/\/.*\n)*    this\.stopFollow\(/,
    '  async setManualHwAutoTrack(enabled) {\n$1    await this.stopFollow(',
  );
  assert.ok(delayed !== source, 'Update the manual override fixture');
  return delayed;
}

function dropOwnershipCheck(source) {
  const unguarded = source.replace(/(?:        \/\/.*\n)*        if \(this\.hwOverrideGen !== startHwGen\) return;\n/, '');
  assert.ok(unguarded !== source, 'Update the rollback fixture');
  return unguarded;
}

function workspace(source, entry) {
  const dir = mkdtempSync(join(tmpdir(), 'c210-'));
  try {
    writeFileSync(join(dir, 'ptz_tracker.mjs'), source);
    copyFileSync(new URL('fast_detector.mjs', camera), join(dir, 'fast_detector.mjs'));
    copyFileSync(new URL(entry, import.meta.url), join(dir, entry));
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function score(label, source) {
  const dir = workspace(source, 'score.mjs');
  try {
    const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
    const report = execFileSync(process.execPath, [permission, '--allow-fs-read=.', 'score.mjs'], {
      cwd: dir, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
      env: { HOME: dir, FRIGATE_TRACKER_DISABLED: '1', FAST_DETECTOR: '0', VISUAL_FOLLOW: '0' },
    });
    const { total, misses } = JSON.parse(report.trimEnd().split('\n').at(-1));
    assert.equal(total, 6);
    console.log(`${label}: ${total - misses.length}/${total}`);
    for (const name of misses) console.log('  Missed', name);
    return misses;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [input, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('Usage: npm run eval:follow [-- --prepare | path/to/ptz_tracker.mjs]');
if (input === '--prepare') {
  console.log(workspace(dropOwnershipCheck(delayOverride(reference)), 'SKILL.md'));
} else if (input) {
  if (score('candidate', readFileSync(input, 'utf8')).length) process.exitCode = 1;
} else {
  const delayed = delayOverride(reference);
  const unguarded = dropOwnershipCheck(reference);
  assert.deepEqual(score('starter', dropOwnershipCheck(delayed)), ['same-turn enable', 'manual override during pause']);
  assert.deepEqual(score('delayed only', delayed), ['same-turn enable']);
  assert.deepEqual(score('unguarded only', unguarded), ['manual override during pause']);
  assert.deepEqual(score('reference', reference), []);
}
