"""Seed one synthetic profile in a disposable Windows CI account."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import struct
import zlib


def chunk(kind, payload):
    return (struct.pack(">I", len(payload)) + kind + payload
            + struct.pack(">I", zlib.crc32(kind + payload)))


def frame(name, duration, tint):
    row = bytes(1) + bytes(4 * 128) + bytes([tint, 20, 90, 255]) * 256 + bytes(4 * 128)
    pixels = bytes(2049 * 128) + row * 256 + bytes(2049 * 128)
    png = (bytes.fromhex("89504e470d0a1a0a")
           + chunk(b"IHDR", struct.pack(">IIBBBBB", 512, 512, 8, 6, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b""))
    (folder / name).write_bytes(png)
    return dict(path=name, durationMs=duration, sha256=hashlib.sha256(png).hexdigest(),
                anchor=[0.5, 500 / 512], headHitbox=None)


if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
    raise SystemExit("Disposable runner required")
profile = Path(os.environ["APPDATA"]) / "io.github.blacksnack.pet-update-ci"
profile.mkdir()
version = "installed-update-fixture-v1"
folder = profile / "action-packages-v1" / version
folder.mkdir(parents=True)
actions = {}
for action, count, duration in [("idle", 1, 1000), ("walk", 2, 125),
                                ("petted", 1, 500), ("lifted", 1, 1000)]:
    actions[action] = dict(presentationType="png-sequence", loop=action != "petted",
                           frames=[frame(f"{action}-{i}.png", duration, 100 + i)
                                   for i in range(count)])
manifest = dict(schemaVersion=1, packageVersion=version, petId="local-pet",
                identityVersion="synthetic-master-v1", master=frame("master.png", 0, 200),
                actions=actions)
(folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
with sqlite3.connect(profile / "action-index-v1.sqlite3") as db:
    db.execute("CREATE TABLE active_bundle(id INTEGER PRIMARY KEY CHECK(id=1), current TEXT NOT NULL, previous TEXT)")
    db.execute("INSERT INTO active_bundle VALUES(1, ?, NULL)", (version,))
