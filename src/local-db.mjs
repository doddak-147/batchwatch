import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

export async function loadMigrations() {
  const directory = new URL('../drizzle/', import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  return Promise.all(files.map((name) => readFile(new URL(name, directory), 'utf8')));
}

export function openLocalDatabase(path, migrations) {
  const connection = new DatabaseSync(path);
  connection.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  connection.exec('CREATE TABLE IF NOT EXISTS local_migrations (id INTEGER PRIMARY KEY);');
  const applied = connection.prepare('SELECT id FROM local_migrations WHERE id=?');
  const record = connection.prepare('INSERT INTO local_migrations (id) VALUES (?)');
  connection.exec('BEGIN IMMEDIATE');
  try {
    for (const [id, sql] of migrations.entries()) {
      if (applied.get(id)) continue;
      connection.exec(sql);
      record.run(id);
    }
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    connection.close();
    throw error;
  }

  function prepare(sql, values = []) {
    const statement = connection.prepare(sql);
    const run = () => ({ meta: { changes: statement.run(...values).changes } });
    return {
      bind: (...parameters) => prepare(sql, parameters),
      first: async () => statement.get(...values) ?? null,
      all: async () => ({ results: statement.all(...values) }),
      run: async () => run(),
      runInTransaction: run,
    };
  }

  return {
    prepare,
    async batch(statements) {
      connection.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => statement.runInTransaction());
        connection.exec('COMMIT');
        return results;
      } catch (error) {
        connection.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => connection.close(),
  };
}
