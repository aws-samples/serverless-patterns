/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *  SPDX-License-Identifier: MIT-0
 */

// Unit tests for the helpers behind the resizing handler. They cover the key
// derivation, the resize and the extracted metadata, so none of them call Amazon S3.
//
//   cd src && npm install && npm test

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { readFileSync } = require('node:fs')

// The AWS SDK resolves the Region lazily, but the handler builds a client on import.
process.env.AWS_REGION = process.env.AWS_REGION || 'us-east-1'

const { thumbnailKey, createThumbnail, objectMetadata } = require('../src/app')

const FIXTURE = path.join(__dirname, '..', 'events', 'example.jpg')
const ETAG = '"b21b84d653bb07b05b1e6b33684dc11b"'

test('thumbnailKey is stable for a repeated event', () => {
  assert.equal(
    thumbnailKey('photo.jpg', ETAG, 480),
    thumbnailKey('photo.jpg', ETAG, 480)
  )
})

test('thumbnailKey includes the width and the ETag prefix', () => {
  assert.equal(thumbnailKey('photo.jpg', ETAG, 480), 'photo-480w-b21b84d6.jpg')
})

test('thumbnailKey keeps the source prefix and replaces the extension', () => {
  assert.equal(thumbnailKey('albums/2026/photo.png', ETAG, 200), 'albums/2026/photo-200w-b21b84d6.jpg')
})

test('thumbnailKey handles a key with no extension', () => {
  assert.equal(thumbnailKey('photo', ETAG, 480), 'photo-480w-b21b84d6.jpg')
})

test('thumbnailKey keeps the whole name of a dotfile', () => {
  // A key of ".jpg" is all extension and no name. Trimming it would leave an
  // empty stem and a key starting with a dash.
  assert.equal(thumbnailKey('.jpg', ETAG, 480), '.jpg-480w-b21b84d6.jpg')
  assert.equal(thumbnailKey('..jpg', ETAG, 480), '..jpg-480w-b21b84d6.jpg')
  assert.equal(thumbnailKey('albums/.jpg', ETAG, 480), 'albums/.jpg-480w-b21b84d6.jpg')
})

test('thumbnailKey only drops the last extension', () => {
  assert.equal(thumbnailKey('photo.tar.gz', ETAG, 480), 'photo.tar-480w-b21b84d6.jpg')
})

test('thumbnailKey handles a multipart ETag', () => {
  // A multipart upload reports "<hex>-<partcount>".
  assert.equal(
    thumbnailKey('photo.jpg', '"b21b84d653bb07b05b1e6b33684dc11b-3"', 480),
    'photo-480w-b21b84d6.jpg'
  )
})

test('thumbnailKey changes when the object content changes', () => {
  const first = thumbnailKey('photo.jpg', '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"', 480)
  const second = thumbnailKey('photo.jpg', '"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"', 480)
  assert.notEqual(first, second)
})

test('createThumbnail resizes to the requested width and reports source metadata', async () => {
  const { data, info, source } = await createThumbnail(FIXTURE, 200)

  assert.equal(info.width, 200)
  assert.equal(info.format, 'jpeg')
  assert.ok(data.length > 0)

  // Read from the source header, not the resized output.
  assert.equal(source.format, 'jpeg')
  assert.equal(source.width, 400)
  assert.equal(source.height, 400)
})

test('createThumbnail does not enlarge an image smaller than the target width', async () => {
  // The fixture is 400 pixels wide, so this target is wider than the source.
  const { info } = await createThumbnail(FIXTURE, 4000)
  assert.equal(info.width, 400)
})

test('createThumbnail keeps the aspect ratio', async () => {
  const { info, source } = await createThumbnail(FIXTURE, 200)
  assert.equal(info.height, Math.round(source.height * 200 / source.width))
})

test('createThumbnail accepts a buffer, as the handler passes it', async () => {
  // The handler collects the S3 response stream into a buffer, and
  // createThumbnail reads metadata from the same sharp instance it then
  // resizes. Cover that path rather than only the file path used above.
  const { data, info, source } = await createThumbnail(readFileSync(FIXTURE), 200)

  assert.equal(source.width, 400)
  assert.equal(info.width, 200)
  assert.equal(data.subarray(0, 2).toString('hex'), 'ffd8') // JPEG start of image
})

test('objectMetadata returns US-ASCII strings that Amazon S3 accepts', async () => {
  const { info, source } = await createThumbnail(FIXTURE, 200)
  const metadata = objectMetadata('albums/café/photo.jpg', source, info)

  for (const [key, value] of Object.entries(metadata)) {
    assert.equal(typeof value, 'string', `${key} should be a string`)
    // eslint-disable-next-line no-control-regex
    assert.match(value, /^[\x00-\x7F]*$/, `${key} should be US-ASCII`)
  }

  assert.equal(metadata['source-key'], 'albums%2Fcaf%C3%A9%2Fphoto.jpg')
  assert.equal(metadata['source-width'], '400')
  assert.equal(metadata['thumbnail-width'], '200')
  // The fixture carries no EXIF Orientation tag, so the default applies.
  assert.equal(metadata['source-orientation'], '1')
})
