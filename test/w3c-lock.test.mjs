import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EMPTY_LOCK_GRACE_MS, sleepSyncMs, withFileLockSync } from '../src/core/atomic-fs.mjs';
import { getRoutingStatsPath, readRoutingStats, recordLightweightRoute } from '../src/core/routing-stats.mjs';

function fixture(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'tg-lock-race-'));
  const lock = getRoutingStatsPath(dataDir) + '.lock';
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, lock, take: fn => withFileLockSync(lock, fn, { timeoutMs: 0 }) };
}

// 子进程只在指定同步点等待，所有锁、进程存活判断与统计更新均走实际实现。
function worker(t, dataDir, body) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { join } from 'node:path';
    import { withFileLockSync, sleepSyncMs } from '${new URL('../src/core/atomic-fs.mjs', import.meta.url)}';
    import { getRoutingStatsPath, recordLightweightRoute } from '${new URL('../src/core/routing-stats.mjs', import.meta.url)}';
    const dataDir = process.argv[1];
    const signal = name => fs.writeFileSync(join(dataDir, name), '');
    const wait = name => {
      const end = Date.now() + 10000;
      while (!fs.existsSync(join(dataDir, name))) {
        if (Date.now() > end) throw Error('同步超时 ' + name);
        sleepSyncMs(2);
      }
    };
    ${body}
  `, dataDir], { stdio: ['ignore', 'ignore', 'inherit'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('子进程异常退出 ' + code)));
  });
}

test('读旧锁后持有者退出，新持有者正在更新时不得误夺锁，分流统计保留 60/60', async t => {
  const { dataDir } = fixture(t);
  const stats = getRoutingStatsPath(dataDir);
  const route = count => recordLightweightRoute({ family: 'flash', tool: 'swarmAdd', count }, { dataDir });
  assert.equal(route(50).lightweightRoutes, 50);
  assert.equal(route(8).lightweightRoutes, 58);
  const wait = name => {
    const end = Date.now() + 10000;
    while (!fs.existsSync(join(dataDir, name))) {
      if (Date.now() > end) assert.fail('同步超时 ' + name);
      sleepSyncMs(2);
    }
  };
  const holder = worker(t, dataDir, `
    withFileLockSync(getRoutingStatsPath(dataDir) + '.lock', () => {
      signal('held');
      wait('observed');
    });
  `);
  wait('held');
  const contender = worker(t, dataDir, `
    const kill = process.kill;
    const pause = Atomics.wait;
    process.kill = (pid, sig) => {
      process.kill = kill;
      signal('observed');
      wait('replaced');
      // 争用者在退避或完成后通知新持有者提交，不靠固定延迟猜测调度。
      Atomics.wait = (...args) => {
        Atomics.wait = pause;
        signal('ready');
        return pause(...args);
      };
      return kill(pid, sig);
    };
    const result = recordLightweightRoute({ family: 'hydrogen', tool: 'invokeSubagent' }, { dataDir });
    signal('ready');
    if (!result) throw Error('未成功累计');
  `);
  await holder;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === stats) {
      fs.writeFileSync(join(dataDir, 'replaced'), '');
      wait('ready');
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  assert.ok(route(1));
  await contender;
  const result = readRoutingStats({ dataDir });
  assert.equal(result.lightweightRoutes, 60);
  assert.deepEqual(result.byFamily, { flash: 59, helium: 0, hydrogen: 1 });
  assert.deepEqual(result.byTool, { swarmAdd: 59, invokeSubagent: 1, runWorkflow: 0 });
});

test('活 PID 或 PID 权限不足时即使超过 staleMs 也不夺锁', t => {
  const { lock, take } = fixture(t);
  const owner = JSON.stringify({ pid: process.pid, nonce: 'live', at: Date.now() - 60000 });
  fs.writeFileSync(lock, owner);
  assert.throws(() => take(() => true), /获取文件锁超时/);
  t.mock.method(process, 'kill', () => { throw Object.assign(Error(), { code: 'EPERM' }); });
  assert.throws(() => take(() => true), /获取文件锁超时/);
  assert.equal(fs.readFileSync(lock, 'utf8'), owner);
});

test('旧空锁回收期间第二位回收者不能在删除之前抢先进入', t => {
  const { lock, take } = fixture(t);
  const old = new Date(Date.now() - EMPTY_LOCK_GRACE_MS - 1000);
  fs.writeFileSync(lock, '');
  fs.utimesSync(lock, old, old);
  let attempts = 0;
  let entered = 0;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', path => {
    if (path === lock && attempts++ === 0) {
      try { take(() => ++entered); } catch (err) { assert.match(err.message, /获取文件锁超时/); }
    }
    return unlink(path);
  });
  syncBuiltinESMExports();
  assert.equal(take(() => ++entered), 1);
  assert.ok(attempts > 0);
  assert.equal(entered, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('锁记录短写期间路径换代，不删除后继持有者的记录', t => {
  const { lock, take } = fixture(t);
  const next = JSON.stringify({ pid: process.pid, nonce: 'replacement', at: Date.now() });
  const write = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd, data, ...args) => {
    if (typeof data !== 'string' || !data.includes('"nonce"')) return write(fd, data, ...args);
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, Buffer.from(next));
    return 0;
  });
  syncBuiltinESMExports();
  assert.throws(() => take(() => assert.fail()), /文件锁写入不完整/);
  assert.equal(fs.readFileSync(lock, 'utf8'), next);
});

test('回收进程中途退出，两把锁都可以恢复，不遗留回收锁', async t => {
  const { lock, dataDir, take } = fixture(t);
  await worker(t, dataDir, `
    const lock = getRoutingStatsPath(dataDir) + '.lock';
    withFileLockSync(lock, () => withFileLockSync(lock + '.reap', () => process.exit(0)));
  `);
  assert.ok(fs.existsSync(lock) && fs.existsSync(lock + '.reap'));
  assert.equal(take(() => 1), 1);
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('回收锁路径是硬链接时拒绝清理，保留原锁和链接两端', t => {
  const { lock, dataDir, take } = fixture(t);
  const other = join(dataDir, 'other');
  const old = new Date(Date.now() - EMPTY_LOCK_GRACE_MS - 1000);
  fs.writeFileSync(lock, '{');
  fs.utimesSync(lock, old, old);
  fs.writeFileSync(other, '保留');
  fs.linkSync(other, lock + '.reap');
  assert.throws(() => take(() => 1), { code: 'ELOCKUNUSABLE' });
  assert.equal(fs.readFileSync(lock, 'utf8'), '{');
  assert.equal(fs.readFileSync(other, 'utf8'), '保留');
  assert.equal(fs.lstatSync(other).nlink, 2);
});

test('空锁仍有两秒宽限，创建者长暂停后不得在已换代的锁上进入', t => {
  const { lock, take } = fixture(t);
  const now = Date.now();
  const old = new Date(now - 500);
  fs.writeFileSync(lock, '');
  fs.utimesSync(lock, old, old);
  assert.throws(() => withFileLockSync(lock, () => 1, { timeoutMs: 0, staleMs: 1 }), /获取文件锁超时/);
  fs.unlinkSync(lock);
  const next = JSON.stringify({ pid: process.pid, nonce: 'new', at: now });
  const write = fs.writeSync;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now + elapsed);
  t.mock.method(fs, 'writeSync', (fd, data, ...args) => {
    if (typeof data === 'string' && data.includes('"nonce"')) {
      elapsed = EMPTY_LOCK_GRACE_MS + 100;
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, Buffer.from(next));
    }
    return write(fd, data, ...args);
  });
  syncBuiltinESMExports();
  assert.throws(() => take(() => assert.fail()), /文件锁已失效/);
  assert.equal(fs.readFileSync(lock, 'utf8'), next);
});

test('写完锁记录后关闭失败，不进入临界区或遗留活 PID 锁', t => {
  const { lock, take } = fixture(t);
  const close = fs.closeSync;
  let once = true;
  t.mock.method(fs, 'closeSync', fd => {
    close(fd);
    if (once) {
      once = false;
      throw Object.assign(Error('关闭失败'), { code: 'EIO' });
    }
  });
  syncBuiltinESMExports();
  assert.throws(() => take(() => assert.fail()), { code: 'EIO' });
  assert.equal(fs.existsSync(lock), false);
});

test('异常退出临界区遇到瞬态释放失败时重新核对持有者，保留业务异常', t => {
  const { lock, take } = fixture(t);
  const unlink = fs.unlinkSync;
  let attempts = 0;
  t.mock.method(fs, 'unlinkSync', path => {
    if (path === lock && attempts++ === 0) throw Object.assign(Error(), { code: 'EBUSY' });
    return unlink(path);
  });
  syncBuiltinESMExports();
  assert.throws(() => take(() => { throw Error('业务异常'); }), /业务异常/);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(attempts, 2);
});

test('释放重试时路径已经换代，保留复用同一 PID 的新锁', t => {
  const { lock, take } = fixture(t);
  const next = JSON.stringify({ pid: process.pid, nonce: 'new', at: Date.now() });
  const unlink = fs.unlinkSync;
  let attempts = 0;
  t.mock.method(fs, 'unlinkSync', path => {
    if (path === lock && attempts++ === 0) {
      fs.writeFileSync(path, next);
      throw Object.assign(Error(), { code: 'EBUSY' });
    }
    return unlink(path);
  });
  syncBuiltinESMExports();
  assert.equal(take(() => 1), 1);
  assert.equal(attempts, 1);
  assert.equal(fs.readFileSync(lock, 'utf8'), next);
});
