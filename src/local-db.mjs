import { DatabaseSync } from 'node:sqlite';

export function openLocalDatabase(path, schema) {
  const connection = new DatabaseSync(path);
  connection.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  connection.exec(schema);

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
