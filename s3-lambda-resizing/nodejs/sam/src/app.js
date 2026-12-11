/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *  SPDX-License-Identifier: MIT-0
 */

// Creates a thumbnail of an image uploaded to Amazon S3.
//
// 1. Derive a deterministic thumbnail key from the source key and ETag.
// 2. Skip the work if that thumbnail already exists.
// 3. Read the source image, extract its metadata, and resize it.
// 4. Write the thumbnail to the destination bucket with the metadata attached.

'use strict'

const {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} = require('@aws-sdk/client-s3')
const sharp = require('sharp')

const s3 = new S3Client({})

const THUMBNAIL_WIDTH = Number(process.env.THUMBNAIL_WIDTH || 480)

// Amazon S3 event notifications are delivered at least once, so the same upload can
// invoke this function more than once. Both the ETag and the width are part of the key,
// so a repeated delivery resolves to the same object and a changed upload resolves to a
// new one. The HeadObject check below then skips work that has already been done, and
// the conditional write in processRecord covers two deliveries running at once.
const thumbnailKey = (sourceKey, eTag, width) => {
  const slash = sourceKey.lastIndexOf('/')
  const prefix = slash === -1 ? '' : sourceKey.slice(0, slash + 1)
  const filename = sourceKey.slice(slash + 1)
  const dot = filename.lastIndexOf('.')
  // Drop the extension, but keep the whole name when everything before the last
  // dot is itself a dot, so a dotfile such as ".jpg" does not end up with an
  // empty stem and a key that starts with a dash.
  const hasStem = dot > 0 && /[^.]/.test(filename.slice(0, dot))
  const stem = hasStem ? filename.slice(0, dot) : filename
  // A multipart ETag looks like "<hex>-<partcount>", so keep only the hex digits.
  const version = eTag.replace(/[^a-fA-F0-9]/g, '').slice(0, 8).toLowerCase()
  return `${prefix}${stem}-${width}w-${version}.jpg`
}

// Returns true when the object is already in the bucket.
const exists = async (Bucket, Key) => {
  try {
    await s3.send(new HeadObjectCommand({ Bucket, Key }))
    return true
  } catch (error) {
    if (error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404) return false
    throw error
  }
}

// Reads the image metadata and returns the thumbnail alongside it.
//
// `autoOrient` applies the EXIF Orientation tag so portrait photos are not sideways.
// Two sharp defaults are deliberately left alone, because an upload is untrusted
// input: `failOn: 'warning'` rejects malformed pixel data instead of working around
// it, and `limitInputPixels` caps the decoded size of an image whose header claims
// very large dimensions.
const createThumbnail = async (body, width) => {
  const image = sharp(body, { autoOrient: true })

  // Read from the image header, without decoding the pixel data.
  const source = await image.metadata()

  const { data, info } = await image
    .resize({ width, withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer({ resolveWithObject: true })

  return { data, info, source }
}

// Amazon S3 only accepts US-ASCII in user metadata, and an object key may hold any
// UTF-8. Percent-encoding the key keeps the value readable and always sendable.
const objectMetadata = (sourceKey, source, info) => ({
  'source-key': encodeURIComponent(sourceKey),
  'source-format': String(source.format),
  // Header dimensions, before `autoOrient` is applied.
  'source-width': String(source.width),
  'source-height': String(source.height),
  'source-orientation': String(source.orientation ?? 1),
  'source-space': String(source.space),
  'source-has-alpha': String(Boolean(source.hasAlpha)),
  'source-has-icc-profile': String(Boolean(source.hasProfile)),
  'thumbnail-width': String(info.width),
  'thumbnail-height': String(info.height)
})

const processRecord = async (record) => {
  const sourceBucket = record.s3.bucket.name
  // An object key arrives URL encoded and may contain spaces or non-ASCII characters.
  const sourceKey = decodeURIComponent(record.s3.object.key.replace(/\+/g, ' '))
  const destinationBucket = process.env.DESTINATION_BUCKETNAME
  const destinationKey = thumbnailKey(sourceKey, record.s3.object.eTag, THUMBNAIL_WIDTH)

  if (await exists(destinationBucket, destinationKey)) {
    console.log(`Skipping ${sourceKey}: s3://${destinationBucket}/${destinationKey} already exists`)
    return
  }

  const sourceObject = await s3.send(new GetObjectCommand({
    Bucket: sourceBucket,
    Key: sourceKey
  }))

  // sharp needs the whole image, so collect the response stream into a buffer.
  const body = Buffer.concat(await sourceObject.Body.toArray())
  const { data, info, source } = await createThumbnail(body, THUMBNAIL_WIDTH)
  const metadata = objectMetadata(sourceKey, source, info)

  try {
    await s3.send(new PutObjectCommand({
      Bucket: destinationBucket,
      Key: destinationKey,
      Body: data,
      ContentType: 'image/jpeg',
      Metadata: metadata,
      // Write only while the key is still absent. The HeadObject check above is
      // a read followed by a write, so two duplicate notifications running at
      // the same time can both get past it. This makes the slower one fail
      // instead of overwriting, which keeps one upload to one object.
      // Needs @aws-sdk/client-s3 3.635.0 or later; an older client drops this
      // field and the write stops being conditional.
      IfNoneMatch: '*'
    }))
  } catch (error) {
    if (error.name === 'PreconditionFailed' || error.$metadata?.httpStatusCode === 412) {
      console.log(`Skipping ${sourceKey}: another invocation wrote ` +
        `s3://${destinationBucket}/${destinationKey} first`)
      return
    }
    throw error
  }

  console.log(`Resized ${source.width}x${source.height} ${source.format} to ` +
    `${info.width}x${info.height} at s3://${destinationBucket}/${destinationKey}`)
  console.log('Extracted metadata: ', JSON.stringify(metadata))
}

exports.handler = async (event) => {
  await Promise.all(event.Records.map(processRecord))
}

// Exported for the unit tests.
exports.thumbnailKey = thumbnailKey
exports.createThumbnail = createThumbnail
exports.objectMetadata = objectMetadata
