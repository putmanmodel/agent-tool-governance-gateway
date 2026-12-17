import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { SQLiteStateStore } from 'kingpin-runtime/state/sqlite';
import { KingpinAuthority } from 'kingpin-runtime';

const observer = `
  import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync(process.argv[1]);
  try {
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
    console.log('available');
  } catch (error) {
    if (error.errcode !== 5) throw error;
    console.log('busy');
  } finally {
    db.close();
  }
`;

function lockState(filename) {
  // The independent process measures the OS lock without modifying any rows.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', observer, filename],
    { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('reopen and exclusive-create refusal preserve the first store lock', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kingpin-runtime-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'actual', 'nested'), { recursive: true });
  const filename = join(directory, 'actual', 'literal #%25.sqlite');
  assert.throws(() => new SQLiteStateStore({ filename }), { code: 'ENOENT' });
  assert.equal(existsSync(filename), false);
  const store = new SQLiteStateStore({ filename, create: true });
  try {
    new KingpinAuthority({ store });
    assert.equal(statSync(filename).mode & 0o777, 0o600);
    assert.equal(lockState(filename), 'available');
    symlinkSync(join(directory, 'actual', 'nested'), join(directory, 'alias'), 'dir');
    const relativeAlias = `${relative(process.cwd(), directory)}/alias/../literal #%25.sqlite`;
    store.transaction(() => {
      assert.equal(lockState(filename), 'busy');
      assert.throws(() => new SQLiteStateStore({ filename, create: true }).close(), { code: 'EEXIST' });
      assert.equal(lockState(filename), 'busy');
      assert.throws(() => new SQLiteStateStore({ filename: relativeAlias }).close(), error => error.errcode === 5);
      assert.equal(lockState(filename), 'busy');
    });
    assert.equal(lockState(filename), 'available');
    new SQLiteStateStore({ filename }).close();
  } finally {
    store.close();
  }
});

test('relative create and reopen follow filesystem traversal through a symlink before ..', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kingpin-runtime-path-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'actual', 'nested'), { recursive: true });
  symlinkSync(join(directory, 'actual', 'nested'), join(directory, 'alias'), 'dir');
  const basename = 'state #%25?.sqlite';
  const relativeAlias = `${relative(process.cwd(), directory)}/alias/../${basename}`;
  const actual = join(directory, 'actual', basename);
  const decoy = join(directory, basename);
  writeFileSync(decoy, 'leave this file alone');

  assert.throws(() => new SQLiteStateStore({ filename: relativeAlias }).close(), { code: 'ENOENT' });
  new SQLiteStateStore({ filename: relativeAlias, create: true }).close();
  const initial = statSync(actual);
  assert.equal(initial.mode & 0o777, 0o600);
  assert.ok(initial.size > 0);
  assert.throws(() => new SQLiteStateStore({ filename: relativeAlias, create: true }).close(), { code: 'EEXIST' });
  new SQLiteStateStore({ filename: relativeAlias }).close();
  new SQLiteStateStore({ filename: relative(process.cwd(), actual) }).close();
  assert.equal(statSync(actual).ino, initial.ino);
  assert.equal(readFileSync(decoy, 'utf8'), 'leave this file alone');
});

test('relative paths with a missing component or a dangling creation target still refuse', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kingpin-runtime-path-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = relative(process.cwd(), directory);
  const missing = `${root}/missing/../state.sqlite`;
  assert.throws(() => new SQLiteStateStore({ filename: missing, create: true }).close(), { code: 'ENOENT' });
  assert.throws(() => new SQLiteStateStore({ filename: missing }).close(), { code: 'ENOENT' });
  assert.equal(existsSync(join(directory, 'state.sqlite')), false);
  symlinkSync('state.sqlite', join(directory, 'dangling.sqlite'));
  const dangling = `${root}/dangling.sqlite`;
  assert.throws(() => new SQLiteStateStore({ filename: dangling, create: true }).close(), { code: 'EEXIST' });
  assert.throws(() => new SQLiteStateStore({ filename: dangling }).close(), { code: 'ENOENT' });
  assert.equal(existsSync(join(directory, 'state.sqlite')), false);
});
