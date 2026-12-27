import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

const vmFlag = '--experimental-vm-modules';
if (!vm.SourceTextModule && !process.execArgv.includes(vmFlag)) {
  const { error, status } = spawnSync(process.execPath, [vmFlag, import.meta.filename], { stdio: 'inherit' });
  if (error) throw error;
  process.exit(status ?? 1);
}

function checkModule(file, input) {
  // Parse each ES module separately, without linking imports or executing code.
  new vm.SourceTextModule(input ?? readFileSync(file, 'utf8'), { identifier: file });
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
