import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

function checkModule(file, input) {
  if (vm.SourceTextModule) {
    // Parse each ES module separately, without linking imports or executing code.
    new vm.SourceTextModule(input ?? readFileSync(file, 'utf8'), { identifier: file });
    return;
  }

  // Keep direct `node scripts/check-syntax.mjs` calls working without the VM flag.
  const args = input === undefined ? ['--check', file] : ['--input-type=module', '--check'];
  execFileSync(process.execPath, args, { input, stdio: ['pipe', 'inherit', 'inherit'] });
}

for (const file of globSync('{cameras,hub,scripts}/**/*.{js,mjs}')) {
  checkModule(file);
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
  for (const [index, [, input]] of scripts.entries()) {
    checkModule(`${file}#script-${index + 1}`, input);
  }
}
