"""
Run the legacy poller against a fake table and check that every write moves
expires_at three days ahead, so a job the poller still owns does not expire.
"""

import importlib.util
import os
import sys
import time
import types
from pathlib import Path

import boto3

ROOT = Path(__file__).resolve().parent.parent


class FakeTable:
    """One PENDING row to scan; update_item records each write's expires_at."""

    def __init__(self):
        self.expiries = []

    def scan(self, **_):
        return {"Items": [{"job_id": "j1", "status": "PENDING", "payload": {}}]}

    def update_item(
        self, ExpressionAttributeNames, ExpressionAttributeValues, **_
    ):
        names = {field: name for name, field in ExpressionAttributeNames.items()}
        alias = names.get("expires_at", "").replace("#f", ":v")
        self.expiries.append(ExpressionAttributeValues.get(alias, 0))


def test_poller_refreshes_expires_at():
    os.environ["JOBS_TABLE"] = "jobs"
    table = FakeTable()
    boto3.resource = lambda *_: types.SimpleNamespace(Table=lambda _n: table)
    sys.path.insert(0, str(ROOT / "before"))
    sys.modules.pop("steps", None)
    spec = importlib.util.spec_from_file_location(
        "worker", ROOT / "before" / "worker.py"
    )
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)

    assert worker.lambda_handler({}, None) == {"processed": 1}
    assert len(table.expiries) == 5
    soonest = int(time.time()) + worker.TTL_SECONDS - 60
    assert all(expiry >= soonest for expiry in table.expiries)
