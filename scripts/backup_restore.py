"""Create a SQLite backup and verify a restored copy in an isolated temporary directory."""

import argparse
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory

TABLES = ("contests", "collection_runs")
SEED = [(1, "item-a"), (2, "item-b"), (3, "item-c")]


def copy_database(source: Path, target: Path) -> None:
    with closing(sqlite3.connect(source)) as original, closing(sqlite3.connect(target)) as copy:
        original.backup(copy)


def checksum(records: dict) -> str:
    return sha256(json.dumps(records, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def seed_database(path: Path) -> None:
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript(
            "CREATE TABLE contests(id INTEGER PRIMARY KEY, payload TEXT NOT NULL);"
            "CREATE TABLE collection_runs(id INTEGER PRIMARY KEY, status TEXT NOT NULL);"
            "INSERT INTO collection_runs VALUES (1, 'succeeded');"
        )
        db.executemany("INSERT INTO contests VALUES (?, ?)", SEED)


def rehearse(scenario: str) -> dict:
    with TemporaryDirectory(prefix="batchwatch-backup-") as folder:
        root = Path(folder)
        source, archive, restored = (root / f"{name}.sqlite" for name in ("source", "backup", "restored"))
        seed_database(source)
        copy_database(source, archive)

        if scenario == "error":
            with closing(sqlite3.connect(archive)) as damaged, damaged:
                damaged.execute("DROP TABLE collection_runs")

        copy_database(archive, restored)
        with closing(sqlite3.connect(restored)) as db:
            integrity = db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            tables = {name for (name,) in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
            rows = db.execute("SELECT id, payload FROM contests ORDER BY id").fetchall()
            metadata = db.execute("SELECT id, status FROM collection_runs ORDER BY id").fetchall() if "collection_runs" in tables else []
            expected = {"contests": SEED, "collection_runs": [(1, "succeeded")]}
            actual = {"contests": rows, "collection_runs": metadata}

        return {
            "phase": "complete",
            "expected_rows": len(SEED),
            "restored_rows": len(rows),
            "integrity_ok": integrity,
            "required_tables_ok": set(TABLES).issubset(tables),
            "checksum_match": checksum(expected) == checksum(actual),
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scenario", choices=("healthy", "error"), default="healthy")
    args = parser.parse_args()
    print(json.dumps(rehearse(args.scenario)))
