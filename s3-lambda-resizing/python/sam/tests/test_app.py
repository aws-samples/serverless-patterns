# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Unit tests for the helpers behind the resizing handler.

They cover the key derivation, the resize and the extracted metadata, so none of
them call Amazon S3.

    cd python/sam
    python3 -m pip install -r tests/requirements.txt
    python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

# Add src to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'src'))

os.environ.setdefault('DESTINATION_BUCKETNAME', 'test-destination-bucket')

from app import create_thumbnail, object_metadata, thumbnail_key  # noqa: E402

FIXTURE = os.path.join(os.path.dirname(__file__), '..', 'events', 'white_dog.jpeg')
ETAG = '"b21b84d653bb07b05b1e6b33684dc11b"'


class TestThumbnailKey(unittest.TestCase):
    """The key has to be stable for a repeated event and unique per upload."""

    def test_stable_for_a_repeated_event(self):
        self.assertEqual(
            thumbnail_key('photo.jpeg', ETAG, 480),
            thumbnail_key('photo.jpeg', ETAG, 480),
        )

    def test_includes_the_width_and_etag_prefix(self):
        self.assertEqual(
            thumbnail_key('photo.jpeg', ETAG, 480), 'photo-480w-b21b84d6.jpg'
        )

    def test_keeps_the_source_prefix_and_replaces_the_extension(self):
        self.assertEqual(
            thumbnail_key('albums/2026/photo.png', ETAG, 200),
            'albums/2026/photo-200w-b21b84d6.jpg',
        )

    def test_handles_a_key_with_no_extension(self):
        self.assertEqual(thumbnail_key('photo', ETAG, 480), 'photo-480w-b21b84d6.jpg')

    def test_keeps_the_whole_name_of_a_dotfile(self):
        # A key of ".jpeg" is all extension and no name. Trimming it would leave
        # an empty stem and a key starting with a dash.
        self.assertEqual(thumbnail_key('.jpeg', ETAG, 480), '.jpeg-480w-b21b84d6.jpg')
        self.assertEqual(
            thumbnail_key('albums/.jpeg', ETAG, 480), 'albums/.jpeg-480w-b21b84d6.jpg'
        )

    def test_handles_a_multipart_etag(self):
        # A multipart upload reports "<hex>-<partcount>".
        self.assertEqual(
            thumbnail_key('photo.jpeg', '"b21b84d653bb07b05b1e6b33684dc11b-3"', 480),
            'photo-480w-b21b84d6.jpg',
        )

    def test_changes_when_the_object_content_changes(self):
        self.assertNotEqual(
            thumbnail_key('photo.jpeg', '"' + 'a' * 32 + '"', 480),
            thumbnail_key('photo.jpeg', '"' + 'b' * 32 + '"', 480),
        )


class TestCreateThumbnail(unittest.TestCase):
    """The resize has to shrink the image and report the source metadata."""

    def test_resizes_to_the_requested_width(self):
        with open(FIXTURE, 'rb') as image:
            data, thumbnail, source = create_thumbnail(image, 200)

        self.assertEqual(thumbnail['width'], 200)
        self.assertGreater(len(data), 0)
        # The output is always JPEG.
        self.assertEqual(data[:2], b'\xff\xd8')

        # Read from the source image, not the resized output.
        self.assertEqual(source['format'], 'JPEG')
        self.assertGreater(source['width'], 200)

    def test_does_not_enlarge_a_smaller_image(self):
        # The fixture is 5472 pixels wide, so this target is wider than the source.
        with open(FIXTURE, 'rb') as image:
            _, thumbnail, source = create_thumbnail(image, 8000)

        self.assertEqual(thumbnail['width'], source['width'])

    def test_keeps_the_aspect_ratio(self):
        with open(FIXTURE, 'rb') as image:
            _, thumbnail, source = create_thumbnail(image, 200)

        expected = round(source['height'] * 200 / source['width'])
        self.assertEqual(thumbnail['height'], expected)


class TestObjectMetadata(unittest.TestCase):
    """Amazon S3 only accepts US-ASCII in user metadata."""

    def test_values_are_us_ascii_strings(self):
        with open(FIXTURE, 'rb') as image:
            _, thumbnail, source = create_thumbnail(image, 200)

        metadata = object_metadata('albums/café/photo.jpeg', source, thumbnail)

        for key, value in metadata.items():
            self.assertIsInstance(value, str, f'{key} should be a string')
            value.encode('ascii')  # raises UnicodeEncodeError if it is not ASCII

        self.assertEqual(metadata['source-key'], 'albums%2Fcaf%C3%A9%2Fphoto.jpeg')
        self.assertEqual(metadata['thumbnail-width'], '200')
        # The fixture carries no EXIF Orientation tag, so the default applies.
        self.assertEqual(metadata['source-orientation'], '1')
        # Formats and booleans are stored lower cased.
        self.assertEqual(metadata['source-format'], 'jpeg')
        self.assertEqual(metadata['source-has-icc-profile'], 'false')


if __name__ == '__main__':
    unittest.main()
