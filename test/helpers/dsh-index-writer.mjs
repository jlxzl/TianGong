// 两个独立宿主都准备好后由父进程统一放行。标脏确保两边都尝试发布索引。
import { createRuntime } from '../../src/hosts/dsh/runtime.mjs';
import { ensureMemoryIndex, markMemoryIndexDirty } from '../../src/hosts/dsh/memory-index-sync.mjs';
import { readMemoryIndexForHook } from '../../src/modules/quota-guard/memory-delivery-index.mjs';

const [workspace, hash, version] = process.argv.slice(2);
const { PLUGIN_DATA: dataDir, TIANGONG_HOME: tiangongHome } = process.env;
if (process.send && dataDir && tiangongHome && workspace && hash && version) {
  const runtime = createRuntime({ dataDir, tiangongHome, workspace }, { version });
  markMemoryIndexDirty(hash);
  process.once('message', () => {
    const result = ensureMemoryIndex(runtime, hash);
    const index = readMemoryIndexForHook(hash, { dataDir });
    process.send({ pid: process.pid, result, titles: index?.entries.map(entry => entry.title) });
  });
  process.send('ready');
}
