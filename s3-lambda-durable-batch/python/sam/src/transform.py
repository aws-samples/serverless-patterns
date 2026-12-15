# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""The per-file work. Replace transform_stream() with your own logic.

Contract: transform_stream(source, sink)

* source.read(size) returns up to size bytes of the input, and b"" at the end.
* sink.write(data) takes the output, in as many pieces as you like.
* Raise any exception to mark the input as a bad record. The worker discards the
  output and copies the input to the quarantine prefix. (An OSError, a boto3 error
  or a botocore error counts as a failure instead, so a retry run picks it up.)

If you have a function from bytes to bytes, use from_bytes(). It holds the whole
file in memory, so size the worker for that.
"""

import gzip

CHUNK_BYTES = 1024 * 1024


def transform_stream(source, sink) -> None:
    """Stand-in: gzip the input, and reject input that starts with b"BAD"."""
    chunk = source.read(CHUNK_BYTES)
    if chunk.startswith(b"BAD"):
        raise ValueError("input starts with the bad-record marker")
    with gzip.GzipFile(fileobj=sink, mode="wb", mtime=0, compresslevel=9) as out:
        while chunk:
            out.write(chunk)
            chunk = source.read(CHUNK_BYTES)


def from_bytes(function):
    """Use a function from bytes to bytes as a transform: transform_stream = from_bytes(f)."""
    return lambda source, sink: sink.write(function(source.read()))
