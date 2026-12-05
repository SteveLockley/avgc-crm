// Read the database's own description of itself: which tables hold data, which
// are search indexes, and an order in which they can be restored.

import type { SchemaObject } from './format';

export interface DatabaseSchema {
  /** Every object needed to recreate the database, tables first. */
  objects: SchemaObject[];
  /** Data tables in restore order (referenced tables before the tables that reference them). */
  tables: string[];
  /** FTS5 search indexes. Their contents are derived, so they are rebuilt, not copied. */
  searchIndexes: string[];
}

const isVirtual = (sql: string) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql);

/** Tables named in REFERENCES clauses of a CREATE TABLE statement. */
export function referencedTables(sql: string): string[] {
  const found = new Set<string>();
  const pattern = /\bREFERENCES\s+(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/gi;
  for (let m = pattern.exec(sql); m; m = pattern.exec(sql)) found.add(m[1] || m[2] || m[3] || m[4]);
  return [...found];
}

/**
 * Order tables so each comes after the tables it references. Tables in a
 * reference cycle (or referencing themselves) keep their alphabetical place;
 * restore copes with those by retrying rows whose parent has not arrived yet.
 */
export function restoreOrder(tables: { name: string; sql: string }[]): string[] {
  const names = tables.map(t => t.name).sort();
  const known = new Set(names);
  const waitingOn = new Map<string, Set<string>>();
  for (const t of tables) {
    waitingOn.set(t.name, new Set(referencedTables(t.sql).filter(r => r !== t.name && known.has(r))));
  }
  const ordered: string[] = [];
  const placed = new Set<string>();
  while (ordered.length < names.length) {
    const ready = names.filter(n => !placed.has(n) && [...waitingOn.get(n)!].every(r => placed.has(r)));
    // A cycle: nothing is ready, so place the first remaining table and carry on
    const next = ready.length ? ready : [names.find(n => !placed.has(n))!];
    for (const n of next) { ordered.push(n); placed.add(n); }
  }
  return ordered;
}

export async function readSchema(db: any): Promise<DatabaseSchema> {
  const result = await db.prepare(
    `SELECT type, name, tbl_name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`
  ).all();
  const all = (result.results || []) as SchemaObject[];

  const searchIndexes = all.filter(o => o.type === 'table' && isVirtual(o.sql)).map(o => o.name).sort();
  // An FTS5 index keeps its data in shadow tables named <index>_data, _idx, …
  const isShadow = (name: string) => searchIndexes.some(v => name.startsWith(v + '_'));

  const objects = all.filter(o => !isShadow(o.name) && !isShadow(o.tbl_name));
  const dataTables = objects.filter(o => o.type === 'table' && !isVirtual(o.sql));
  const tables = restoreOrder(dataTables);

  const rank = (o: SchemaObject) => {
    if (o.type === 'table') return isVirtual(o.sql) ? 1 : 0;
    return o.type === 'index' ? 2 : o.type === 'view' ? 3 : 4;
  };
  const position = new Map(tables.map((name, i) => [name, i]));
  objects.sort((a, b) =>
    rank(a) - rank(b) ||
    (position.get(a.name) ?? 0) - (position.get(b.name) ?? 0) ||
    a.name.localeCompare(b.name)
  );
  return { objects, tables, searchIndexes };
}
