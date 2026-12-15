# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Tests for validation, packing, retry selection and the manifest."""

import pytest

import batch_lib as lib

CEILING = 2 * 1024**3  # the stack default for MaxFileBytes


def parse(allowed="input/", ceiling=CEILING, **event):
    event = {"run_id": "r1", "input_prefix": "input/", **event}
    return lib.parse_event(event, allowed, ceiling)


def files(sizes):
    return [{"key": f"f{i:03d}", "size": s, "etag": "e"} for i, s in enumerate(sizes)]


@pytest.mark.parametrize("run_id", ["", "x" * 65, "has space", "a/b", "a.b", None, 7])
def test_invalid_run_ids_are_refused(run_id):
    with pytest.raises(ValueError, match="run_id"):
        lib.validate_run_id(run_id)


def test_run_id_is_checked_before_anything_else():
    with pytest.raises(ValueError, match="run_id"):
        lib.parse_event({"run_id": "bad id", "input_prefix": 5}, "", 0)


def test_defaults():
    config = parse()
    assert config["max_files_per_partition"] == 50
    assert config["max_bytes_per_partition"] == 512 * 1024**2
    assert config["max_concurrency"] == lib.DEFAULT_MAX_CONCURRENCY == 5
    assert config["max_file_bytes"] == CEILING and config["retry_of"] is None


@pytest.mark.parametrize("bad", [0, -1, "5", 1.5, True])
def test_numbers_must_be_positive_integers(bad):
    with pytest.raises(ValueError, match="max_concurrency"):
        parse(max_concurrency=bad)


@pytest.mark.parametrize("prefix", ["/abs/", "runs/x/", "other/", None, 5])
def test_input_prefix_must_start_with_the_stack_prefix(prefix):
    with pytest.raises(ValueError, match="input_prefix"):
        parse(input_prefix=prefix)


@pytest.mark.parametrize("allowed", ["", "input", "/input/", "runs/", "runs/x/"])
def test_the_stack_prefix_must_be_safe(allowed):
    with pytest.raises(ValueError, match="InputPrefix"):
        parse(allowed=allowed)


def test_event_can_lower_max_file_bytes_but_not_raise_it():
    assert parse()["max_file_bytes"] == CEILING
    assert parse(max_file_bytes=1_000_000)["max_file_bytes"] == 1_000_000
    assert parse(max_file_bytes=CEILING)["max_file_bytes"] == CEILING
    with pytest.raises(ValueError, match="above the stack's MaxFileBytes"):
        parse(max_file_bytes=CEILING + 1)


def test_retry_of_must_be_valid_and_different():
    with pytest.raises(ValueError, match="retry_of"):
        parse(retry_of="bad id")
    with pytest.raises(ValueError, match="different run"):
        parse(retry_of="r1")


def test_packing_respects_the_file_and_byte_caps():
    parts = lib.plan_partitions(files([10] * 7), max_files=3, max_bytes=10**9)
    assert [len(p) for p in parts] == [3, 3, 1]
    parts = lib.plan_partitions(files([60, 50, 40, 30]), max_files=9, max_bytes=100)
    assert all(sum(f["size"] for f in p) <= 100 for p in parts) and len(parts) == 2


def test_a_file_over_the_byte_cap_gets_its_own_partition():
    parts = lib.plan_partitions(files([500, 1, 1]), max_files=9, max_bytes=100)
    assert sorted(len(p) for p in parts) == [1, 2]


def test_packing_is_deterministic():
    sizes = [5, 9, 5, 1, 9, 3]
    assert lib.plan_partitions(files(sizes), 2, 12) == lib.plan_partitions(
        files(list(sizes)), 2, 12
    )


def test_retry_selects_failed_missing_and_now_fitting_oversize_files():
    previous = {
        "retry_of": None,
        "files": [
            {"key": "f000", "status": "succeeded"},
            {"key": "f001", "status": "failed"},
            {"key": "f002", "status": "quarantined"},
            {"key": "f003", "status": "oversize"},
            {"key": "f004", "status": "oversize"},
        ],
    }
    objects = files([1, 1, 1, 50, 500]) + [{"key": "new", "size": 1, "etag": "e"}]
    picked = lib.select_retry_candidates(objects, previous, 100)
    assert [o["key"] for o in picked] == ["f001", "f003", "new"]


def test_retry_of_a_retry_is_refused():
    with pytest.raises(ValueError, match="itself a retry"):
        lib.select_retry_candidates([], {"retry_of": "r0", "files": []}, 10)


def test_manifest_counts_orders_and_records_the_effective_config():
    config = parse(max_file_bytes=40)
    entries = [
        lib.entry({"key": k, "size": 1, "etag": "e"}, s)
        for k, s in [
            ("b", "failed"),
            ("a", "succeeded"),
            ("c", "skipped"),
            ("d", "empty"),
        ]
    ]
    manifest = lib.build_manifest(config, "t0", "t1", {"worker": ["3"]}, entries)
    assert [e["key"] for e in manifest["files"]] == list("abcd")
    assert manifest["counts"] == {
        "succeeded": 1,
        "skipped": 1,
        "failed": 1,
        "quarantined": 0,
        "oversize": 0,
        "empty": 1,
        "total": 4,
    }
    assert manifest["config"]["max_file_bytes"] == 40
    assert "run_id" not in manifest["config"] and manifest["run_id"] == "r1"
