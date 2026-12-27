"""Local operation journal. The operator keeps the identity file outside backups."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import uuid


def initialize_identity(path):
    identity = {"installation": str(uuid.uuid4()), "generation": 1}
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
        json.dump(identity, stream)
        stream.flush()
        os.fsync(stream.fileno())
    sync_parent(path)
    return identity


def sync_parent(path):
    fd = os.open(Path(path).parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def advance_generation(path):
    """Called under the daemon's exclusive installation lock before restore startup."""
    identity = json.loads(path.read_text())
    identity["generation"] += 1
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        json.dump(identity, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(stream.name, path)
    sync_parent(path)
    return identity


class Journal:
    def __init__(self, path, identity, *, initialize=False, restore=False):
        self.path = path
        self.identity = identity
        if initialize:
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        with self.transaction() as conn:
            if initialize:
                conn.execute("CREATE TABLE identity(installation TEXT PRIMARY KEY, generation INTEGER NOT NULL)")
                conn.execute("INSERT INTO identity VALUES (?,?)", (identity["installation"], identity["generation"]))
                conn.execute("""CREATE TABLE operations(
                    id TEXT PRIMARY KEY, digest TEXT NOT NULL, body BLOB, state TEXT NOT NULL,
                    deadline REAL NOT NULL, terminal REAL, result BLOB, cancel INTEGER NOT NULL DEFAULT 0)""")
            row = conn.execute("SELECT * FROM identity").fetchone()
            if row["installation"] != identity["installation"]:
                raise ValueError("journal installation mismatch")
            if restore:
                if row["generation"] >= identity["generation"]:
                    raise ValueError("restore requires an advanced generation")
                conn.execute("UPDATE identity SET generation=?", (identity["generation"],))
                conn.execute("""UPDATE operations SET state='indeterminate', body=NULL
                                WHERE state IN ('accepted','launching','running')""")
            elif row["generation"] != identity["generation"]:
                raise ValueError("journal generation mismatch")
            conn.execute("""UPDATE operations SET state='indeterminate', body=NULL
                            WHERE state IN ('launching','running')""")

    @contextmanager
    def transaction(self):
        conn = sqlite3.connect(self.path.resolve().as_uri() + "?mode=rw", uri=True)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.commit()
        finally:
            conn.close()

    def status(self, operation):
        with self.transaction() as conn:
            row = conn.execute("SELECT state, digest, cancel FROM operations WHERE id=?", (operation,)).fetchone()
            fields = dict(row) if row else {"state": "unknown"}
            if fields["state"] == "resource_exhausted":
                fields.update(state="failed", reason="resource_exhausted")
            return {**self.identity, "id": operation, **fields}

    def accept(self, operation, body, expected):
        if expected != self.identity:
            raise ValueError("journal generation mismatch")
        digest = hashlib.sha256(body).hexdigest()
        with self.transaction() as conn:
            row = conn.execute("SELECT digest FROM operations WHERE id=?", (operation,)).fetchone()
            if row and row["digest"] != digest:
                raise ValueError("operation digest mismatch")
            if not row:
                conn.execute("""INSERT INTO operations(id,digest,body,state,deadline)
                                VALUES(?,?,?,'accepted',?)""", (operation, digest, body, time.time()+600))
        return self.status(operation)

    def claim(self):
        with self.transaction() as conn:
            conn.execute("""UPDATE operations SET terminal=? WHERE terminal IS NULL
                            AND state NOT IN ('accepted','launching','running')""", (time.time(),))
            conn.execute("UPDATE operations SET result=NULL WHERE result IS NOT NULL AND terminal<?",
                         (time.time()-86400,))
            conn.execute("DELETE FROM operations WHERE terminal<?", (time.time()-172800,))
            conn.execute("""UPDATE operations SET state='not_started',body=NULL
                            WHERE state='accepted' AND deadline<=?""", (time.time(),))
            row = conn.execute("SELECT * FROM operations WHERE state='accepted' ORDER BY deadline LIMIT 1").fetchone()
            if row:
                conn.execute("UPDATE operations SET state='launching' WHERE id=?", (row["id"],))
            return row

    def cancel(self, operation, digest):
        with self.transaction() as conn:
            if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
                raise ValueError("invalid cancellation digest")
            conn.execute("""INSERT INTO operations(id,digest,state,deadline,cancel)
                            VALUES(?,?,'cancelled',?,1) ON CONFLICT(id) DO NOTHING""",
                         (operation, digest, time.time()))
            if conn.execute("SELECT digest FROM operations WHERE id=?", (operation,)).fetchone()[0] != digest:
                raise ValueError("operation digest mismatch")
            conn.execute("""UPDATE operations SET cancel=1,
                            body=CASE WHEN state='accepted' THEN NULL ELSE body END,
                            state=CASE WHEN state='accepted' THEN 'cancelled' ELSE state END
                            WHERE id=? AND state IN ('accepted','launching','running')""", (operation,))
        return self.status(operation)
