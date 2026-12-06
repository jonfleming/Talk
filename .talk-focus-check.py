import sqlite3
import tempfile
from pathlib import Path
from typing import Any

from talk_daemon.storage import Storage

server_source = Path("talk_daemon/server.py").read_text(encoding="utf-8")
focus_source = server_source[server_source.index("def _optional_text") : server_source.index("\ndef main")]
namespace: dict[str, Any] = {"Any": Any}
exec(focus_source, namespace)
_focus_from = namespace["_focus_from"]

root = Path(tempfile.mkdtemp())
db = root / "old.db"
with sqlite3.connect(db) as connection:
    connection.execute(
        """
        CREATE TABLE sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            model_name TEXT NOT NULL,
            device_name TEXT NOT NULL,
            language TEXT NOT NULL
        )
        """
    )
    connection.execute(
        """
        CREATE TABLE utterances (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            text TEXT NOT NULL,
            duration_ms INTEGER NOT NULL,
            latency_ms INTEGER NOT NULL,
            injected INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    connection.execute(
        "INSERT INTO sessions (started_at, model_name, device_name, language) VALUES ('t', 'm', 'd', 'en')"
    )
    connection.execute(
        "INSERT INTO utterances (session_id, created_at, text, duration_ms, latency_ms, injected) VALUES (1, 't', 'old', 1, 1, 0)"
    )

storage = Storage(db)
session_id = storage.start_session("small.en", "default", "en")
storage.add_utterance(session_id, "hello", 10, 20, False, "Untitled - Notepad", "notepad.exe")
updated = storage.set_session_focus(session_id, "Updated title", "notepad.exe")
rows = {row["text"]: row for row in storage.list_recent_utterances()}
focus = _focus_from(
    {
        "focusedTitle": "  Hi\nThere ",
        "focusedExe": r"C:\Windows\System32\notepad.exe",
    }
)
assert updated == 1, updated
assert rows["hello"]["focused_title"] == "Updated title"
assert rows["hello"]["focused_exe"] == "notepad.exe"
assert rows["old"]["focused_title"] is None
assert rows["old"]["focused_exe"] is None
assert focus == ("Hi There", "notepad.exe"), focus

fresh = Storage(root / "fresh.db")
fresh_session = fresh.start_session("small.en", "default", "en")
fresh.add_utterance(fresh_session, "new", 1, 1, False, None, "Code.exe")
fresh_rows = fresh.list_recent_utterances()
assert fresh_rows[0]["focused_title"] is None
assert fresh_rows[0]["focused_exe"] == "Code.exe"
columns = {
    row[1]
    for row in sqlite3.connect(db).execute("PRAGMA table_info(utterances)")
}
assert {"focused_title", "focused_exe"} <= columns
print("storage ok")
