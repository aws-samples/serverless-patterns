# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Upload test files to the pattern's bucket, with your default AWS credentials.

Example: python scripts/seed_inputs.py --bucket amzn-s3-demo-bucket --large 3

Bad files start with BAD, so the sample transform rejects them. Large files are
random bytes, which do not compress, so --large-bytes 20971520 gives an output that
uploads in several parts.
"""

import argparse
import random
from concurrent.futures import ThreadPoolExecutor

import boto3


def build_objects(prefix, count, bad, large, large_bytes, seed=1):
    """Return (key, body) pairs. The same arguments always give the same objects."""
    rng = random.Random(seed)  # nosec B311 - test data, not a security use
    bad_positions = set(rng.sample(range(count), min(bad, count)))
    objects = []
    for i in range(count):
        size = rng.randint(1_000, 20_000)
        text = (f"record {i} " * (size // 10 + 1)).encode()[:size]
        if i in bad_positions:
            objects.append((f"{prefix}bad-{i:05d}.txt", b"BAD " + text))
        else:
            objects.append((f"{prefix}file-{i:05d}.txt", text))
    for i in range(large):
        objects.append((f"{prefix}large-{i:03d}.txt", rng.randbytes(large_bytes)))
    return objects


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--bucket", required=True, help="stack output BucketName")
    parser.add_argument("--prefix", default="input/")
    parser.add_argument("--count", type=int, default=2000, help="regular files")
    parser.add_argument("--bad", type=int, default=20, help="of those, bad files")
    parser.add_argument("--large", type=int, default=0, help="extra large files")
    parser.add_argument("--large-bytes", type=int, default=2_000_000)
    args = parser.parse_args()

    s3 = boto3.client("s3")
    objects = build_objects(
        args.prefix, args.count, args.bad, args.large, args.large_bytes
    )
    with ThreadPoolExecutor(max_workers=16) as pool:
        list(
            pool.map(
                lambda item: s3.put_object(
                    Bucket=args.bucket, Key=item[0], Body=item[1]
                ),
                objects,
            )
        )
    print(f"Uploaded {len(objects)} objects to s3://{args.bucket}/{args.prefix}")


if __name__ == "__main__":
    main()
