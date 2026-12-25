import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { differences, shrunk, unsound } from './fingerprint.mjs';
import { connectionFrom, ident, literal } from './postgres.mjs';
import { planRotation } from './rotation.mjs';
import { backupName, parseName } from './store.mjs';

const at = (date, good = true) => ({ name: date, at: `${date}T02-00-00Z`, good });
const names = (list) => list.map((b) => b.name);

describe('which old backups may go', () => {
  it('keeps the newest ones and the newest of each month', () => {
    const days = ['10-30', '10-31', '11-29', '11-30', '12-01', '12-02'].map((d) => at(`2026-${d}`));
    const plan = planRotation(days, { keep: 2, keepMonthly: 3 });
    assert.deepEqual(names(plan.keep), ['2026-12-02', '2026-12-01', '2026-11-30', '2026-10-31']);
    assert.deepEqual(names(plan.remove), ['2026-11-29', '2026-10-30']);
  });

  it('never counts a damaged copy as one that is kept, and never removes it', () => {
    const copies = [at('2026-12-03', false), at('2026-12-02', false), at('2026-12-01')];
    const plan = planRotation(copies, { keep: 1, keepMonthly: 0 });
    assert.deepEqual(names(plan.keep), ['2026-12-01']);
    assert.deepEqual(plan.remove, []);
    assert.deepEqual(names(plan.damaged), ['2026-12-03', '2026-12-02']);
  });

  it('refuses to keep nothing', () => {
    assert.throws(() => planRotation([at('2026-12-01')], { keep: 0, keepMonthly: 0 }));
  });
});

const rule = { table: 'loans', name: 'loans_one_open_per_copy', rule: 'UNIQUE', holds: true };
const guard = { table: 'public.audit_log', name: 'audit_log_no_truncate', enabled: true };
const print = (change = {}) => ({
  tables: [
    { table: 'public.genres', rows: 2, checksum: '20' },
    { table: 'public.loans', rows: 4, checksum: '10' },
  ],
  rules: [rule],
  guards: [guard],
  shelves: { copiesWithoutTheirLoan: 0, copiesWithoutTheirHold: 0 },
  ...change,
});

describe('comparing a copy with the original', () => {
  it('accepts an identical copy', () => {
    assert.deepEqual(differences(print(), print()), []);
    assert.deepEqual(unsound(print()), []);
  });

  it('names a table that is missing, shorter, different or new', () => {
    const [genres, loans] = print().tables;
    const against = (tables) => differences(print(), print({ tables }))[0];
    assert.match(against([genres]), /loans is missing/);
    assert.match(against([genres, { ...loans, rows: 3 }]), /3 rows instead of 4/);
    assert.match(against([{ ...genres, checksum: '21' }, loans]), /content of public.genres/);
    assert.match(
      against([genres, loans, { table: 'public.x', rows: 0, checksum: '0' }]),
      /public.x/,
    );
  });

  it('notices a constraint or a guard that is gone, changed or switched off', () => {
    assert.match(differences(print(), print({ rules: [] }))[0], /missing rule loans/);
    const weaker = print({ rules: [{ ...rule, rule: 'INDEX' }] });
    assert.match(differences(print(), weaker)[0], /missing rule/);
    const off = print({ guards: [{ ...guard, enabled: false }] });
    assert.match(differences(print(), off)[0], /missing guard/);
    assert.match(unsound(off)[0], /switched off/);
  });

  it('notices copies that no loan or hold explains', () => {
    const shelves = { copiesWithoutTheirLoan: 1, copiesWithoutTheirHold: 2 };
    assert.equal(unsound(print({ shelves })).length, 2);
  });

  it('notices loans that disappeared, and lets other tables shrink', () => {
    const [genres, loans] = print().tables;
    assert.deepEqual(shrunk(print(), print({ tables: [{ ...genres, rows: 1 }, loans] })), []);
    assert.equal(shrunk(print(), print({ tables: [genres, { ...loans, rows: 3 }] })).length, 1);
    assert.equal(shrunk(print(), print({ tables: [genres] })).length, 1);
  });
});

describe('names and addresses', () => {
  it('reads back the name it gives a backup', () => {
    const name = backupName('my library_1', new Date('2026-12-25T05:02:35.678Z'));
    assert.equal(name, 'library_my-library_1_2026-12-25T05-02-35Z');
    assert.deepEqual(parseName(name), { database: 'my-library_1', at: '2026-12-25T05-02-35Z' });
    assert.equal(parseName(`.partial-${name}`), null);
    assert.equal(parseName('holiday photos'), null);
  });

  it('takes a database address apart and refuses one that is not', () => {
    const { user, password, database } = connectionFrom('postgres://me:p%40ss@db.test/library');
    assert.deepEqual([user, password, database], ['me', 'p@ss', 'library']);
    for (const bad of [undefined, 'library', 'https://db.test/library', 'postgres://db.test']) {
      assert.throws(() => connectionFrom(bad));
    }
  });

  it('quotes names and values', () => {
    assert.equal(ident('a"b'), '"a""b"');
    assert.equal(literal("O'Neil"), "'O''Neil'");
  });
});
