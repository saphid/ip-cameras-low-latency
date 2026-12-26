import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';

for (const file of globSync('{cameras,hub,scripts}/**/*.{js,mjs}')) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

for (const file of [
  'cameras/tapo-c660/public/index.html',
  'cameras/tapo-c210/index.html',
  'cameras/reolink-doorbell/index.html',
  'hub/index.html',
]) {
  const html = readFileSync(file, 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/g)];
  if (!scripts.length) throw new Error('Missing script in ' + file);
  for (const [, input] of scripts) {
    execFileSync(process.execPath, ['--input-type=module', '--check'], {
      input,
      stdio: ['pipe', 'inherit', 'inherit'],
    });
  }
}
