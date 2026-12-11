# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Creates a thumbnail of an image uploaded to Amazon S3.

1. Derive a deterministic thumbnail key from the source key and ETag.
2. Skip the work if that thumbnail already exists.
3. Read the source image, extract its metadata, and resize it.
4. Write the thumbnail to the destination bucket with the metadata attached.
"""

import io
import os
import warnings
from urllib.parse import quote, unquote_plus

import boto3
from botocore.exceptions import ClientError
from PIL import Image, ImageOps

s3_client = boto3.client('s3')

# An upload is untrusted input. Pillow warns about a decompression bomb once an
# image passes MAX_IMAGE_PIXELS but only raises above twice that, so promote the
# warning to an error and let the invocation fail rather than decode the image.
warnings.simplefilter('error', Image.DecompressionBombWarning)

THUMBNAIL_WIDTH = int(os.environ.get('THUMBNAIL_WIDTH', '480'))

# EXIF tag 274 holds the Orientation value.
ORIENTATION_TAG = 274

# head_object reports a missing key as 404; the other codes cover bucket variants.
NOT_FOUND_CODES = ('404', 'NoSuchKey', 'NotFound')

# A rejected IfNoneMatch write comes back as 412.
PRECONDITION_FAILED_CODES = ('412', 'PreconditionFailed')


def thumbnail_key(source_key, etag, width):
    """Return a deterministic key for the thumbnail of a given object version.

    Amazon S3 event notifications are delivered at least once, so the same upload
    can invoke this function more than once. Both the ETag and the width are part
    of the key, so a repeated delivery resolves to the same object and a changed
    upload resolves to a new one. The exists() check then skips work that has
    already been done, and the conditional write in lambda_handler covers two
    deliveries running at once.
    """
    head, separator, filename = source_key.rpartition('/')
    prefix = head + separator
    stem = os.path.splitext(filename)[0]
    # A multipart ETag looks like "<hex>-<partcount>", so keep only the hex digits.
    version = ''.join(c for c in etag if c in '0123456789abcdefABCDEF')[:8].lower()
    return f'{prefix}{stem}-{width}w-{version}.jpg'


def exists(bucket, key):
    """Return True when the object is already in the bucket."""
    try:
        s3_client.head_object(Bucket=bucket, Key=key)
        return True
    except ClientError as error:
        if error.response['Error']['Code'] in NOT_FOUND_CODES:
            return False
        raise


def create_thumbnail(body, width):
    """Return the thumbnail bytes, its size, and the source image metadata."""
    with Image.open(body) as image:
        # Read this before transforming the image: operations such as
        # exif_transpose clear the format attribute.
        source = {
            'format': image.format,
            'width': image.width,
            'height': image.height,
            'mode': image.mode,
            'orientation': image.getexif().get(ORIENTATION_TAG, 1),
            'has_icc_profile': 'icc_profile' in image.info,
        }

        # Apply the EXIF Orientation tag so portrait photos are not left sideways.
        oriented = ImageOps.exif_transpose(image)

        # Match the width, keep the aspect ratio, and never enlarge an image that
        # is already narrower. Pillow's own thumbnail() fits inside a box, which
        # would bound the height too, so the width is applied directly here.
        if oriented.width > width:
            height = max(1, round(oriented.height * width / oriented.width))
            oriented = oriented.resize((width, height), Image.Resampling.LANCZOS)

        buffer = io.BytesIO()
        # JPEG has no alpha channel, so flatten modes such as RGBA and P.
        oriented.convert('RGB').save(buffer, format='JPEG', quality=80)
        thumbnail = {'width': oriented.width, 'height': oriented.height}

    return buffer.getvalue(), thumbnail, source


def object_metadata(source_key, source, thumbnail):
    """Build the user metadata for the thumbnail.

    Amazon S3 only accepts US-ASCII in user metadata, and an object key may hold
    any UTF-8. Percent-encoding the key keeps the value readable and sendable.
    """
    # Formats and booleans are lower cased, so a consumer reading these values
    # does not have to allow for both 'JPEG' and 'jpeg', or 'True' and 'true'.
    return {
        'source-key': quote(source_key, safe=''),
        'source-format': str(source['format']).lower(),
        # Header dimensions, before the EXIF Orientation tag is applied.
        'source-width': str(source['width']),
        'source-height': str(source['height']),
        'source-orientation': str(source['orientation']),
        'source-mode': str(source['mode']),
        'source-has-icc-profile': str(source['has_icc_profile']).lower(),
        'thumbnail-width': str(thumbnail['width']),
        'thumbnail-height': str(thumbnail['height']),
    }


def lambda_handler(event, context):
    destination_bucket = os.environ['DESTINATION_BUCKETNAME']

    for record in event['Records']:
        source_bucket = record['s3']['bucket']['name']
        # An object key arrives URL encoded and may contain spaces or non-ASCII characters.
        source_key = unquote_plus(record['s3']['object']['key'])
        destination_key = thumbnail_key(
            source_key, record['s3']['object']['eTag'], THUMBNAIL_WIDTH
        )

        if exists(destination_bucket, destination_key):
            print(
                f'Skipping {source_key}: '
                f's3://{destination_bucket}/{destination_key} already exists'
            )
            continue

        source_object = s3_client.get_object(Bucket=source_bucket, Key=source_key)
        body = io.BytesIO(source_object['Body'].read())

        data, thumbnail, source = create_thumbnail(body, THUMBNAIL_WIDTH)
        metadata = object_metadata(source_key, source, thumbnail)

        try:
            s3_client.put_object(
                Bucket=destination_bucket,
                Key=destination_key,
                Body=data,
                ContentType='image/jpeg',
                Metadata=metadata,
                # Write only while the key is still absent. The exists() check
                # above is a read followed by a write, so two duplicate
                # notifications running at the same time can both get past it.
                # This makes the slower one fail instead of overwriting, which
                # keeps one upload to one object.
                IfNoneMatch='*',
            )
        except ClientError as error:
            if error.response['Error']['Code'] not in PRECONDITION_FAILED_CODES:
                raise
            print(
                f'Skipping {source_key}: another invocation wrote '
                f's3://{destination_bucket}/{destination_key} first'
            )
            continue

        print(
            f'Resized {source["width"]}x{source["height"]} {source["format"]} to '
            f'{thumbnail["width"]}x{thumbnail["height"]} at '
            f's3://{destination_bucket}/{destination_key}'
        )
        print(f'Extracted metadata: {metadata}')
