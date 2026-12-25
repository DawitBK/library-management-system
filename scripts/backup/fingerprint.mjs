/**
 * What a database holds, reduced to something two copies can be compared by: how many rows each
 * table has and a checksum of their content, which constraints and indexes it has, which guards
 * (triggers) are in place, and whether loans, holds and copies agree. The backup records it from the
 * same snapshot the dump is taken from, and the restore works it out again on the copy.
 */
import { ident } from './postgres.mjs';

/** The application never deletes a row from these. If one gets shorter, the database is not the one it was. */
export const NEVER_SHORTER = [
  'public.audit_log',
  'public.loans',
  'public.fines',
  'public.holds',
  'public.members',
  'public.member_notices',
];

/** Everything whose text form depends on a setting is pinned, so two servers write a row the same way. */
const PIN_FORMATS = `set timezone = 'UTC'; set datestyle = 'ISO, MDY'; set intervalstyle = 'postgres';
  set extra_float_digits = 1; set bytea_output = 'hex'; set search_path = public`;

const OURS = `n.nspname <> 'information_schema' and n.nspname not like 'pg\\_%'`;

export async function fingerprint(session) {
  await session.exec(PIN_FORMATS);
  const names = await session.query(`
    select n.nspname as schema, c.relname as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind = 'r' and ${OURS} order by 1, 2`);
  const tables = [];
  for (const { schema, name } of names) {
    // A sum of row checksums does not depend on the order the rows are read in.
    const [row] = await session.query(`
      select count(*)::int8 as rows,
             coalesce(sum(('x' || substr(md5(t::text), 1, 15))::bit(60)::int8), 0)::text as checksum
        from ${ident(schema)}.${ident(name)} t`);
    tables.push({ table: `${schema}.${name}`, rows: row.rows, checksum: row.checksum });
  }
  const rules = await session.query(`
    select c.relname as "table", k.conname as name, pg_get_constraintdef(k.oid) as rule, k.convalidated as holds
      from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
     where ${OURS} and k.contype <> 'n'
    union all
    select c.relname, i.relname, pg_get_indexdef(i.oid), x.indisvalid
      from pg_index x join pg_class i on i.oid = x.indexrelid join pg_class c on c.oid = x.indrelid
      join pg_namespace n on n.oid = c.relnamespace
     where ${OURS}
     order by 1, 2, 3`);
  const guards = await session.query(`
    select n.nspname || '.' || c.relname as "table", t.tgname as name, t.tgenabled <> 'D' as enabled
      from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal
     order by 1, 2`);
  const has = (name) => tables.some((t) => t.table === `public.${name}`);
  return { tables, rules, guards, shelves: has('holds') ? await shelves(session) : null };
}

/** Copies whose status is not explained by a loan or a hold, both ways. */
async function shelves(session) {
  const [row] = await session.query(`
    select
      (select count(*)::int from book_copies c
         left join loans l on l.copy_id = c.id and l.returned_at is null
        where (c.status = 'on_loan') <> (l.id is not null)) as "copiesWithoutTheirLoan",
      (select count(*)::int from book_copies c
         left join holds h on h.copy_id = c.id and h.status = 'ready'
        where (c.status = 'held') <> (h.id is not null)) as "copiesWithoutTheirHold"`);
  return row;
}

/** What is wrong inside one copy, in words; empty when it is sound. */
export function unsound(print) {
  const problems = print.guards
    .filter((g) => !g.enabled)
    .map((g) => `the guard ${g.name} on ${g.table} is switched off`);
  for (const r of print.rules) {
    if (!r.holds) problems.push(`the rule ${r.name} on ${r.table} was never checked`);
  }
  if (!print.shelves) return problems;
  const { copiesWithoutTheirLoan, copiesWithoutTheirHold } = print.shelves;
  if (copiesWithoutTheirLoan > 0) {
    problems.push(`${copiesWithoutTheirLoan} copies and the open loans do not agree`);
  }
  if (copiesWithoutTheirHold > 0) {
    problems.push(`${copiesWithoutTheirHold} copies and the holds ready for pickup do not agree`);
  }
  return problems;
}

/** How a copy differs from the original, in words; empty when they are the same. */
export function differences(original, copy) {
  const found = [];
  const copies = new Map(copy.tables.map((t) => [t.table, t]));
  for (const t of original.tables) {
    const c = copies.get(t.table);
    copies.delete(t.table);
    if (!c) found.push(`table ${t.table} is missing`);
    else if (c.rows !== t.rows) found.push(`${t.table} has ${c.rows} rows instead of ${t.rows}`);
    else if (c.checksum !== t.checksum) found.push(`the content of ${t.table} is different`);
  }
  for (const extra of copies.keys()) found.push(`table ${extra} was not in the backup`);
  const missing = (list, others, key, what) => {
    const present = new Set(others.map(key));
    for (const item of list)
      if (!present.has(key(item))) found.push(`missing ${what} ${key(item)}`);
  };
  missing(original.rules, copy.rules, (r) => `${r.table}: ${r.name} ${r.rule}`, 'rule');
  const guard = (g) => `${g.table}: ${g.name}${g.enabled ? '' : ' (off)'}`;
  missing(original.guards, copy.guards, guard, 'guard');
  return found;
}

/** Tables that should only grow and have fewer rows than they had before. */
export function shrunk(before, after) {
  const rows = new Map(after.tables.map((t) => [t.table, t.rows]));
  return before.tables
    .filter((t) => NEVER_SHORTER.includes(t.table) && (rows.get(t.table) ?? 0) < t.rows)
    .map((t) => `${t.table} had ${t.rows} rows and now has ${rows.get(t.table) ?? 0}`);
}
