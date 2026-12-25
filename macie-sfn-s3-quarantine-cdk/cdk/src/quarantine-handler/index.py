# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""
AWS Lambda handler for Amazon Macie sensitive data findings.
Supports two modes:
  - quarantine: copy the analyzed version of the object to the quarantine bucket,
    confirm the copy, then delete every version and delete marker of that key
    from the monitored bucket (the bucket has versioning turned on)
  - tag_only: tag the object with finding metadata without moving it
"""

import os
from datetime import datetime, timezone
from urllib.parse import urlencode

import boto3


s3 = boto3.client('s3')
QUARANTINE_BUCKET = os.environ['QUARANTINE_BUCKET']

# DeleteObjects accepts up to 1,000 keys per request
DELETE_BATCH_SIZE = 1000


def handler(event, context):
    """Handle quarantine or tag-only operations for sensitive data objects."""
    bucket_name = event['bucketName']
    # The s3Object block of the Macie finding. versionId is optional in the schema.
    s3_object = event['s3Object']
    object_key = s3_object['key']
    version_id = s3_object.get('versionId') or None
    finding_id = event['findingId']
    severity = event['severity']
    tag_only = event.get('tagOnly', False)

    timestamp = datetime.now(timezone.utc).isoformat()

    tags = [
        {'Key': 'MacieFinding', 'Value': finding_id},
        {'Key': 'MacieSeverity', 'Value': severity},
        {'Key': 'QuarantineDate', 'Value': timestamp},
    ]

    if tag_only:
        return tag_object(bucket_name, object_key, version_id, tags)
    return quarantine_object(bucket_name, object_key, version_id, tags, finding_id)


def tag_object(bucket_name, object_key, version_id, tags):
    """Tag the analyzed version of the object with Macie finding metadata."""
    params = {'Bucket': bucket_name, 'Key': object_key, 'Tagging': {'TagSet': tags}}
    if version_id:
        params['VersionId'] = version_id
    try:
        s3.put_object_tagging(**params)
        return {
            'status': 'TAGGED',
            'bucket': bucket_name,
            'key': object_key,
            'tags': tags,
        }
    except Exception as e:
        print(f'Error tagging object: {e}')
        raise


def quarantine_object(bucket_name, object_key, version_id, tags, finding_id):
    """Copy the object to the quarantine bucket, then remove every version from the source."""
    quarantine_key = f'quarantined/{finding_id}/{object_key}'
    source = {'Bucket': bucket_name, 'Key': object_key}
    if version_id:
        # Copy the exact version that Macie analyzed, even if a newer version or a delete marker exists
        source['VersionId'] = version_id

    try:
        source_head = s3.head_object(**source)

        s3.copy_object(
            Bucket=QUARANTINE_BUCKET,
            Key=quarantine_key,
            CopySource=source,
            MetadataDirective='COPY',
            TaggingDirective='REPLACE',
            Tagging=urlencode([(t['Key'], t['Value']) for t in tags]),
        )

        # Confirm the copy before anything is deleted from the source
        copy_head = s3.head_object(Bucket=QUARANTINE_BUCKET, Key=quarantine_key)
        if copy_head['ContentLength'] != source_head['ContentLength']:
            raise RuntimeError(
                f"Quarantine copy size {copy_head['ContentLength']} does not match "
                f"source size {source_head['ContentLength']}; source left in place"
            )

        versions_deleted = delete_all_versions(bucket_name, object_key)

        return {
            'status': 'QUARANTINED',
            'sourceBucket': bucket_name,
            'sourceKey': object_key,
            'quarantineBucket': QUARANTINE_BUCKET,
            'quarantineKey': quarantine_key,
            'versionsDeleted': versions_deleted,
        }
    except Exception as e:
        print(f'Error quarantining object: {e}')
        raise


def delete_all_versions(bucket_name, object_key):
    """Permanently delete every version and delete marker of exactly this key."""
    to_delete = []
    paginator = s3.get_paginator('list_object_versions')
    # Prefix also matches longer keys that start with object_key, so match the key exactly
    for page in paginator.paginate(Bucket=bucket_name, Prefix=object_key):
        for entry in page.get('Versions', []) + page.get('DeleteMarkers', []):
            if entry['Key'] == object_key:
                to_delete.append({'Key': entry['Key'], 'VersionId': entry['VersionId']})

    for start in range(0, len(to_delete), DELETE_BATCH_SIZE):
        response = s3.delete_objects(
            Bucket=bucket_name,
            Delete={'Objects': to_delete[start:start + DELETE_BATCH_SIZE], 'Quiet': True},
        )
        errors = response.get('Errors', [])
        if errors:
            raise RuntimeError(f'Could not delete {len(errors)} version(s) of {object_key}: {errors[:3]}')

    return len(to_delete)
