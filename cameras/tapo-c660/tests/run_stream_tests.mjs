import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { createStreamFixtures } from './stream_fixtures.mjs';

const fixtures = createStreamFixtures(loadConfig().ffmpegBin);
try {
  for (const file of ['test_snapshot.mjs', 'test_raw_stream.mjs', 'test_server_e2e.mjs']) {
    const script = fileURLToPath(new URL(file, import.meta.url));
    execFileSync(process.execPath, [script, '--fixtures', fixtures.dir], { stdio: 'inherit' });
  }
} finally {
  fixtures.cleanup();
}
