"""Media worker: turns uploads in incoming/ into renditions, off the request path.

Images are resized here with Pillow. Videos are handed to AWS Elemental
MediaConvert. Each upload is keyed by its S3 checksum, so a repeated event
or a re-upload of the same bytes is skipped.
"""

import hashlib
import io
import json
import logging
import os
import urllib.parse

import boto3
from botocore.exceptions import ClientError
from PIL import Image, ImageOps

logger = logging.getLogger()
logger.setLevel(logging.INFO)

s3 = boto3.client("s3")
# MediaConvert takes requests on its Regional endpoint. DescribeEndpoints is no
# longer needed.
mediaconvert = boto3.client("mediaconvert")

BUCKET = os.environ["MEDIA_BUCKET"]
MEDIACONVERT_ROLE_ARN = os.environ["MEDIACONVERT_ROLE_ARN"]
IMAGE_WIDTHS = (320, 1280)


def handler(event, context):
    failures = []
    for record in event["Records"]:
        try:
            body = json.loads(record["body"])
            # S3 sends a test event when the notification is first set up.
            if body.get("Event") == "s3:TestEvent":
                continue
            for s3_record in body.get("Records", []):
                key = urllib.parse.unquote_plus(s3_record["s3"]["object"]["key"])
                process(key)
        except Exception:
            logger.exception("Failed message %s", record["messageId"])
            failures.append({"itemIdentifier": record["messageId"]})
    # Only the failed messages go back to the queue.
    return {"batchItemFailures": failures}


def process(key):
    if not key.startswith("incoming/"):
        return
    name = key[len("incoming/"):]
    media_id = name.rsplit(".", 1)[0]

    try:
        head = s3.head_object(Bucket=BUCKET, Key=key, ChecksumMode="ENABLED")
    except ClientError as err:
        if err.response["Error"]["Code"] in ("404", "NoSuchKey"):
            logger.info("Already gone, skipping %s", key)
            return
        raise
    # S3 adds a CRC64NVME checksum to new uploads by default.
    checksum = head.get("ChecksumCRC64NVME") or head["ETag"].strip('"')

    marker_key = f"renditions/{media_id}/_source.json"
    marker = read_json(marker_key)
    if marker and marker.get("checksum") == checksum:
        logger.info("Same bytes already processed, skipping %s", key)
        return

    # An empty file has no bytes to read, so a range request would fail.
    if head["ContentLength"] == 0:
        quarantine(key, name)
        return

    first_bytes = s3.get_object(Bucket=BUCKET, Key=key, Range="bytes=0-15")["Body"].read()
    kind = detect_kind(first_bytes)

    if kind is None:
        quarantine(key, name)
        return
    if kind == "image":
        resize_image(key, media_id)
    else:
        start_video_job(key, media_id, checksum)

    s3.put_object(
        Bucket=BUCKET,
        Key=marker_key,
        Body=json.dumps({"checksum": checksum, "kind": kind, "source": key}),
        ContentType="application/json",
    )


def detect_kind(data):
    """Checks the file's first bytes, not its name or content type."""
    if data.startswith(b"\xff\xd8\xff") or data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image"
    # MP4 and MOV files have an "ftyp" box at byte 4. HEIC and AVIF images and
    # audio-only M4A files use the same box, so leave those brands out.
    not_video = (b"heic", b"heix", b"mif1", b"msf1", b"avif", b"M4A ", b"M4B ", b"M4P ")
    if data[4:8] == b"ftyp" and data[8:12] not in not_video:
        return "video"
    return None


def quarantine(key, name):
    logger.warning("Unsupported file, moving to quarantine: %s", key)
    s3.copy_object(
        Bucket=BUCKET,
        Key=f"quarantine/{name}",
        CopySource={"Bucket": BUCKET, "Key": key},
    )
    s3.delete_object(Bucket=BUCKET, Key=key)


def resize_image(key, media_id):
    original = s3.get_object(Bucket=BUCKET, Key=key)["Body"].read()
    with Image.open(io.BytesIO(original)) as image:
        image = ImageOps.exif_transpose(image).convert("RGB")
        for width in IMAGE_WIDTHS:
            copy = image.copy()
            copy.thumbnail((width, width * 10))
            out = io.BytesIO()
            copy.save(out, format="JPEG", quality=85)
            s3.put_object(
                Bucket=BUCKET,
                Key=f"renditions/{media_id}/w{width}.jpg",
                Body=out.getvalue(),
                ContentType="image/jpeg",
            )
    logger.info("Wrote %d image renditions for %s", len(IMAGE_WIDTHS), media_id)


def start_video_job(key, media_id, checksum):
    # The same media ID and bytes always give the same token, so MediaConvert
    # doesn't start a second job for a repeated event.
    token = hashlib.sha256(f"{media_id}:{checksum}".encode()).hexdigest()
    job = mediaconvert.create_job(
        Role=MEDIACONVERT_ROLE_ARN,
        ClientRequestToken=token,
        UserMetadata={"mediaId": media_id[:256]},
        Settings={
            "Inputs": [
                {
                    "FileInput": f"s3://{BUCKET}/{key}",
                    "AudioSelectors": {"Audio Selector 1": {"DefaultSelection": "DEFAULT"}},
                }
            ],
            "OutputGroups": [
                {
                    "Name": "File Group",
                    "OutputGroupSettings": {
                        "Type": "FILE_GROUP_SETTINGS",
                        # Writes renditions/<media-id>/video.mp4
                        "FileGroupSettings": {
                            "Destination": f"s3://{BUCKET}/renditions/{media_id}/video"
                        },
                    },
                    "Outputs": [
                        {
                            "ContainerSettings": {"Container": "MP4"},
                            "VideoDescription": {
                                "CodecSettings": {
                                    "Codec": "H_264",
                                    "H264Settings": {
                                        "RateControlMode": "QVBR",
                                        "MaxBitrate": 5000000,
                                        "QvbrSettings": {"QvbrQualityLevel": 7},
                                        "SceneChangeDetect": "TRANSITION_DETECTION",
                                    },
                                }
                            },
                            "AudioDescriptions": [
                                {
                                    "CodecSettings": {
                                        "Codec": "AAC",
                                        "AacSettings": {
                                            "Bitrate": 96000,
                                            "CodingMode": "CODING_MODE_2_0",
                                            "SampleRate": 48000,
                                        },
                                    }
                                }
                            ],
                        }
                    ],
                }
            ],
        },
    )
    logger.info("Started MediaConvert job %s for %s", job["Job"]["Id"], media_id)


def read_json(key):
    try:
        return json.loads(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read())
    except ClientError as err:
        if err.response["Error"]["Code"] in ("NoSuchKey", "404"):
            return None
        raise
