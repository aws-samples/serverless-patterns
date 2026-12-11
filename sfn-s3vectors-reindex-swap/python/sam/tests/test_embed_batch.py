"""Unit tests for the chunking and the write-pacing arithmetic.

These cover the decisions made before any AWS call, so they need no credentials:

    cd sfn-s3vectors-reindex-swap/python/sam && python3 -m unittest discover -s tests -v
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "embed_batch"))

import app  # noqa: E402


class MinRequestInterval(unittest.TestCase):
    def test_the_documented_defaults_give_one_second(self):
        # 500 vectors a call, 5 workers, 2,500 vectors a second ceiling. Five
        # full batches a second hits the ceiling exactly, so each of the five
        # workers may send one call per second.
        self.assertEqual(
            app.min_request_interval(
                vectors_per_request=500, concurrency=5, target_per_second=2500
            ),
            1.0,
        )

    def test_the_whole_budget_is_used_and_not_exceeded(self):
        # Whatever the settings, concurrency x (vectors per call / interval)
        # must come out at the target rate rather than above it.
        for vectors, workers, target in (
            (500, 5, 2500),
            (500, 1, 2500),
            (100, 10, 2500),
            (500, 20, 2500),
            (250, 4, 1000),
        ):
            interval = app.min_request_interval(vectors, workers, target)
            achieved = workers * (vectors / interval)
            self.assertAlmostEqual(achieved, target, places=6)

    def test_more_workers_wait_longer(self):
        # Adding workers must not increase the aggregate rate, so each one slows.
        few = app.min_request_interval(500, 2, 2500)
        many = app.min_request_interval(500, 10, 2500)
        self.assertGreater(many, few)

    def test_a_lower_target_leaves_headroom(self):
        # Halving the target must double the wait, which is how you leave room
        # for another writer on the same index.
        full = app.min_request_interval(500, 5, 2500)
        half = app.min_request_interval(500, 5, 1250)
        self.assertEqual(half, full * 2)

    def test_a_single_worker_at_the_api_maximum(self):
        # One worker sending 500 at a time can legally send five a second.
        self.assertEqual(app.min_request_interval(500, 1, 2500), 0.2)

    def test_rejects_a_nonsense_target(self):
        with self.assertRaises(ValueError):
            app.min_request_interval(500, 5, 0)


class ChunkText(unittest.TestCase):
    def test_short_text_is_one_chunk(self):
        self.assertEqual(app.chunk_text("hello", size=100, overlap=10), ["hello"])

    def test_chunks_overlap_by_the_requested_amount(self):
        chunks = app.chunk_text("abcdefghij", size=4, overlap=1)
        self.assertEqual(chunks, ["abcd", "defg", "ghij"])
        # The last character of each chunk repeats as the first of the next.
        self.assertEqual(chunks[0][-1], chunks[1][0])

    def test_the_tail_is_not_emitted_twice(self):
        # The loop must stop once a chunk reaches the end of the text.
        chunks = app.chunk_text("abcdefghij", size=5, overlap=2)
        self.assertEqual(chunks, ["abcde", "defgh", "ghij"])
        self.assertEqual("".join(c[0] for c in chunks), "adg")

    def test_chunks_tile_the_text_and_reach_the_end(self):
        # Deliberately non-periodic, so a chunk cannot be matched at the wrong
        # offset by accident.
        text = "".join(chr(ord("a") + (i * 7) % 26) for i in range(250))
        for size, overlap in ((50, 10), (37, 0), (100, 99), (7, 3)):
            chunks = app.chunk_text(text, size=size, overlap=overlap)
            step = size - overlap
            label = f"size={size} overlap={overlap}"

            # Each chunk is the slice its position implies.
            for i, chunk in enumerate(chunks):
                self.assertEqual(chunk, text[i * step : i * step + size], label)

            # The last chunk runs to the end, so no characters are dropped.
            self.assertTrue(chunks, label)
            self.assertTrue(text.endswith(chunks[-1]), label)
            self.assertEqual((len(chunks) - 1) * step + len(chunks[-1]), len(text), label)

    def test_empty_and_whitespace_text_produce_nothing(self):
        # An empty document must not create a vector with no content.
        for text in ("", "   ", "\n\n\t"):
            self.assertEqual(app.chunk_text(text, size=10, overlap=2), [])

    def test_zero_overlap_is_allowed(self):
        self.assertEqual(app.chunk_text("abcdef", size=3, overlap=0), ["abc", "def"])

    def test_overlap_equal_to_size_is_rejected(self):
        # Otherwise the window would never advance and the loop never end.
        with self.assertRaises(ValueError):
            app.chunk_text("abcdef", size=3, overlap=3)

    def test_overlap_larger_than_size_is_rejected(self):
        with self.assertRaises(ValueError):
            app.chunk_text("abcdef", size=3, overlap=5)

    def test_non_positive_size_is_rejected(self):
        with self.assertRaises(ValueError):
            app.chunk_text("abcdef", size=0, overlap=0)


class VectorKey(unittest.TestCase):
    def test_key_combines_document_and_chunk(self):
        self.assertEqual(app.vector_key("documents/a.txt", 0), "documents/a.txt#0")

    def test_keys_are_deterministic(self):
        # A rebuild must produce the same keys, so a rerun overwrites rather
        # than duplicating.
        first = [app.vector_key("documents/a.txt", i) for i in range(3)]
        second = [app.vector_key("documents/a.txt", i) for i in range(3)]
        self.assertEqual(first, second)

    def test_keys_are_unique_per_chunk_and_document(self):
        keys = [
            app.vector_key(doc, i)
            for doc in ("documents/a.txt", "documents/b.txt")
            for i in range(5)
        ]
        self.assertEqual(len(keys), len(set(keys)))


if __name__ == "__main__":
    unittest.main()
