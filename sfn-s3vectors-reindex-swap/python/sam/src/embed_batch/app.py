"""Embed a batch of documents and write them to a new S3 Vectors index.

Amazon S3 Vectors publishes several write limits per vector index, and the one
that binds a bulk rebuild is not the obvious one:

  * 500 vectors per PutVectors call
  * 1,000 PutVectors and DeleteVectors requests per second per index
  * 2,500 vectors inserted or deleted per second per index
  * 140 MBps, and a 20 MiB request payload

At the maximum batch size, the request-per-second ceiling allows 500,000
vectors per second, so it never binds. The 2,500 vectors per second ceiling
does. Five full batches per second reaches it exactly, which is why this
function paces itself against the Map state's concurrency rather than writing
as fast as it can.

Crossing a limit returns 429 TooManyRequestsException. Pacing is the primary
control; the botocore standard retry mode is the backstop.
"""

import json
import logging
import os
import time

import boto3
from botocore.config import Config

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

SOURCE_BUCKET = os.environ.get("SOURCE_BUCKET", "")
VECTOR_BUCKET = os.environ.get("VECTOR_BUCKET", "")
MODEL_ID = os.environ.get("MODEL_ID", "amazon.titan-embed-text-v2:0")
DIMENSION = int(os.environ.get("DIMENSION", "1024"))

# The API maximum. Larger batches are cheaper per vector, so there is no reason
# to send less than a full one except at the end of a run.
VECTORS_PER_REQUEST = int(os.environ.get("VECTORS_PER_REQUEST", "500"))
# The documented per-index ceiling on vectors inserted per second.
TARGET_VECTORS_PER_SECOND = int(os.environ.get("TARGET_VECTORS_PER_SECOND", "2500"))
# Must match the Map state's MaxConcurrency, or the pacing below is wrong.
MAP_CONCURRENCY = int(os.environ.get("MAP_CONCURRENCY", "5"))

CHUNK_CHARS = int(os.environ.get("CHUNK_CHARS", "1000"))
CHUNK_OVERLAP = int(os.environ.get("CHUNK_OVERLAP", "100"))

# Standard mode retries throttling responses with exponential backoff and
# jitter. It is the backstop for a burst that pacing did not smooth out.
_retry = Config(retries={"max_attempts": 10, "mode": "standard"})

s3 = boto3.client("s3", config=_retry)
bedrock = boto3.client("bedrock-runtime", config=_retry)

# s3vectors is a recent addition to boto3. This function uses the copy bundled
# with the Lambda Python runtime rather than pinning its own, so the version is
# logged at cold start: an UnknownServiceError here means the runtime predates
# the client, and boto3 then has to be added to requirements.txt.
logger.info("boto3 %s", boto3.__version__)
s3vectors = boto3.client("s3vectors", config=_retry)


def min_request_interval(
    vectors_per_request=None, concurrency=None, target_per_second=None
):
    """Seconds this worker waits between PutVectors calls.

    Every worker writes to the same index, so the limit is shared. Each one
    takes an equal slice: at 500 vectors a call, 5 workers and a 2,500 per
    second ceiling, that is one call per worker per second.
    """
    # Compared against None rather than falsiness, so a misconfigured 0 raises
    # below instead of silently falling back to the default.
    if vectors_per_request is None:
        vectors_per_request = VECTORS_PER_REQUEST
    if concurrency is None:
        concurrency = MAP_CONCURRENCY
    if target_per_second is None:
        target_per_second = TARGET_VECTORS_PER_SECOND

    if vectors_per_request <= 0 or concurrency <= 0:
        raise ValueError("vectors_per_request and concurrency must be positive")
    if target_per_second <= 0:
        raise ValueError("target_per_second must be positive")
    return (vectors_per_request * concurrency) / target_per_second


def chunk_text(text, size=None, overlap=None):
    """Split text into overlapping chunks, dropping whitespace-only results."""
    size = CHUNK_CHARS if size is None else size
    overlap = CHUNK_OVERLAP if overlap is None else overlap
    if size <= 0:
        raise ValueError("chunk size must be positive")
    if overlap >= size:
        # Without this the window would never advance.
        raise ValueError("chunk overlap must be smaller than chunk size")

    text = text.strip()
    if not text:
        return []

    step = size - overlap
    chunks = []
    start = 0
    while start < len(text):
        chunk = text[start : start + size]
        if chunk.strip():
            chunks.append(chunk)
        if start + size >= len(text):
            break
        start += step
    return chunks


def vector_key(document_key, chunk_index):
    """Deterministic key, so a rerun of the same document overwrites itself."""
    return f"{document_key}#{chunk_index}"


def embed(text):
    response = bedrock.invoke_model(
        modelId=MODEL_ID,
        contentType="application/json",
        accept="application/json",
        body=json.dumps(
            {"inputText": text, "dimensions": DIMENSION, "normalize": True}
        ),
    )
    return json.loads(response["body"].read())["embedding"]


def _put(index_name, vectors, last_request_at):
    """Write one batch, waiting first if the pace calls for it."""
    wait = min_request_interval() - (time.monotonic() - last_request_at)
    if last_request_at and wait > 0:
        time.sleep(wait)
    s3vectors.put_vectors(
        vectorBucketName=VECTOR_BUCKET, indexName=index_name, vectors=vectors
    )
    return time.monotonic()


def handler(event, context):
    index_name = event["BatchInput"]["indexName"]
    items = event["Items"]

    buffer = []
    written = 0
    requests = 0
    documents = 0
    last_request_at = 0.0

    for item in items:
        key = item["Key"]
        if key.endswith("/"):
            # The zero-byte object a console "folder" creates.
            continue

        body = s3.get_object(Bucket=SOURCE_BUCKET, Key=key)["Body"].read()
        text = body.decode("utf-8", errors="replace")
        documents += 1

        for index, chunk in enumerate(chunk_text(text)):
            buffer.append(
                {
                    "key": vector_key(key, index),
                    "data": {"float32": embed(chunk)},
                    # "text" is declared non-filterable at index creation, so it
                    # does not consume the much smaller filterable budget.
                    "metadata": {"source": key, "chunk": index, "text": chunk},
                }
            )

            if len(buffer) >= VECTORS_PER_REQUEST:
                last_request_at = _put(index_name, buffer, last_request_at)
                written += len(buffer)
                requests += 1
                buffer = []

    if buffer:
        last_request_at = _put(index_name, buffer, last_request_at)
        written += len(buffer)
        requests += 1

    logger.info(
        "Wrote %s vectors from %s document(s) into %s in %s request(s)",
        written,
        documents,
        index_name,
        requests,
    )
    return {"written": written, "requests": requests, "documents": documents}
