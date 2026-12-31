#  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
#
#  Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
#  with the License. A copy of the License is located at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
#  OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
#  and limitations under the License.

"""
The part of the `dataset` package the job cache used, on the stdlib sqlite3 module.
dataset pulled SQLAlchemy, alembic and mako for a handful of single-table calls.

Kept from dataset: one connection per thread, autocommit outside `with db:`, `with db:`
(nestable) as one transaction committed at the outermost exit, rows as dicts, keyword
filters where a list/tuple/set means IN and None means IS NULL, and a filter on a
column the table lacks matching nothing.
"""

import sqlite3
import threading
from enum import Enum
from typing import Any, Dict, Iterable, List, Optional, Sequence, Union


def _row(cursor: sqlite3.Cursor, values: tuple) -> Dict[str, Any]:
    return {column[0]: value for column, value in zip(cursor.description, values)}


def _value(value: Any) -> Any:
    return value.value if isinstance(value, Enum) else value


class SqliteTable:
    def __init__(self, db: 'SqliteDb', name: str):
        self.db = db
        self.name = name

    def _where(self, filters: Dict[str, Any]):
        columns = self.db.columns(self.name)
        clauses, params = [], []
        for column, value in filters.items():
            # only known column names reach the SQL text
            if column not in columns:
                clauses.append('0')
            elif isinstance(value, (list, tuple, set)):
                values = [_value(v) for v in value]
                clauses.append(f'"{column}" IN ({", ".join("?" * len(values))})')
                params += values
            elif value is None:
                clauses.append(f'"{column}" IS NULL')
            else:
                clauses.append(f'"{column}" = ?')
                params.append(_value(value))
        return (' WHERE ' + ' AND '.join(clauses)) if clauses else '', params

    def find(
        self,
        order_by: Union[str, Sequence[str], None] = None,
        _limit: Optional[int] = None,
        _offset: Optional[int] = None,
        **filters,
    ) -> List[Dict[str, Any]]:
        where, params = self._where(filters)
        sql = f'SELECT * FROM {self.name}{where}'
        columns = self.db.columns(self.name)
        orderings = []
        for ordering in [order_by] if isinstance(order_by, str) else order_by or []:
            column = ordering.lstrip('-')
            if column in columns:
                direction = 'DESC' if ordering.startswith('-') else 'ASC'
                orderings.append(f'"{column}" {direction}')
        if orderings:
            sql += ' ORDER BY ' + ', '.join(orderings)
        if _limit is not None or _offset:
            sql += ' LIMIT ? OFFSET ?'
            params += [-1 if _limit is None else _limit, _offset or 0]
        return self.db.execute(sql, params).fetchall()

    def find_one(self, **filters) -> Optional[Dict[str, Any]]:
        rows = self.find(_limit=1, **filters)
        return rows[0] if rows else None

    def all(self) -> List[Dict[str, Any]]:
        return self.find()

    def count(self, **filters) -> int:
        where, params = self._where(filters)
        return self.db.execute(
            f'SELECT count(*) AS n FROM {self.name}{where}', params
        ).fetchone()['n']

    def insert(self, row: Dict[str, Any]) -> int:
        names = ', '.join(f'"{name}"' for name in row)
        marks = ', '.join('?' * len(row))
        return self.db.execute(
            f'INSERT INTO {self.name} ({names}) VALUES ({marks})',
            [_value(v) for v in row.values()],
        ).lastrowid

    def update(self, row: Dict[str, Any], keys: Iterable[str]) -> int:
        keys = list(keys)
        where, params = self._where({key: row.get(key) for key in keys})
        values = {name: value for name, value in row.items() if name not in keys}
        if not values:
            return self.count(**{key: row.get(key) for key in keys})
        sets = ', '.join(f'"{name}" = ?' for name in values)
        return self.db.execute(
            f'UPDATE {self.name} SET {sets}{where}',
            [_value(v) for v in values.values()] + params,
        ).rowcount

    def upsert(self, row: Dict[str, Any], keys: Iterable[str]) -> bool:
        if self.update(row, keys) == 0:
            self.insert(row)
        return True

    def delete(self, **filters) -> bool:
        where, params = self._where(filters)
        return self.db.execute(f'DELETE FROM {self.name}{where}', params).rowcount > 0


class SqliteDb:
    # SQLite serialises writers; with the default rollback journal a writer also blocks
    # every reader, and the API's job listings share this file with the job monitor's
    # writes. WAL lets readers run beside the writer and the busy timeout keeps a writer
    # waiting instead of failing.
    BUSY_TIMEOUT_SECONDS = 30

    def __init__(self, path: str):
        self.path = path
        self._local = threading.local()
        self._columns: Dict[str, set] = {}
        self._connections: List[sqlite3.Connection] = []
        self._lock = threading.Lock()

    def connect(self) -> sqlite3.Connection:
        """a connection of the caller's own: plain tuple rows and sqlite3's own transactions"""
        conn = sqlite3.connect(
            self.path, timeout=self.BUSY_TIMEOUT_SECONDS, check_same_thread=False
        )
        conn.execute('PRAGMA journal_mode=WAL')
        conn.execute('PRAGMA synchronous=NORMAL')
        return conn

    @property
    def _conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, 'conn', None)
        if conn is None:
            conn = self.connect()
            conn.isolation_level = None
            conn.row_factory = _row
            self._local.conn = conn
            self._local.depth = 0
            with self._lock:
                self._connections.append(conn)
        return conn

    def execute(self, sql: str, params: Union[Sequence, Dict] = ()) -> sqlite3.Cursor:
        return self._conn.execute(sql, params)

    def query(self, sql: str, **params) -> List[Dict[str, Any]]:
        return self.execute(sql, params).fetchall()

    def columns(self, table: str) -> set:
        if table not in self._columns:
            self._columns[table] = {
                row['name'] for row in self.execute(f'PRAGMA table_info({table})')
            }
        return self._columns[table]

    @property
    def tables(self) -> List[str]:
        return [
            row['name']
            for row in self.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' "
                "AND name NOT LIKE 'sqlite_%'"
            )
        ]

    def __contains__(self, table: str) -> bool:
        return table in self.tables

    def __getitem__(self, table: str) -> SqliteTable:
        return SqliteTable(self, table)

    def ensure_index(
        self, table: str, columns: List[str], name: str, unique: bool = False
    ):
        """create the index unless one already covers these columns, as dataset did"""
        for index in self.execute(f'PRAGMA index_list({table})').fetchall():
            covered = {
                row['name']
                for row in self.execute(f'PRAGMA index_info("{index["name"]}")')
            }
            if set(columns) <= covered:
                return
        kind = 'UNIQUE INDEX' if unique else 'INDEX'
        self.execute(f'CREATE {kind} {name} ON {table} ({", ".join(columns)})')

    def __enter__(self) -> 'SqliteDb':
        conn = self._conn
        if self._local.depth == 0:
            conn.execute('BEGIN')
        self._local.depth += 1
        return self

    def __exit__(self, error_type, error_value, traceback):
        self._local.depth -= 1
        if self._local.depth == 0:
            self._conn.execute('COMMIT' if error_type is None else 'ROLLBACK')

    def close(self):
        with self._lock:
            connections, self._connections = self._connections, []
        for conn in connections:
            conn.close()
        self._local = threading.local()
