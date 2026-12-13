"""The real classifier on our sample set (eval/samples.jsonl). Needs the
weights: runs in the image's test stage (MODERATION_MODEL_DIR=/model), is
skipped elsewhere."""

import json
import os
from pathlib import Path

import pytest

MODEL_DIR = os.environ.get("MODERATION_MODEL_TESTS_DIR")
pytestmark = pytest.mark.skipif(not MODEL_DIR, reason="needs the model weights")


def test_sample_set_meets_the_bar():
    from app.classifier import TransformersClassifier
    from app.config import DEFAULT_HOLD_THRESHOLD

    samples = [json.loads(line) for line in (Path(__file__).parent.parent / "eval" / "samples.jsonl").read_text().splitlines()]
    model = TransformersClassifier(MODEL_DIR)
    scores = model.scores([s["text"] for s in samples])
    false_alarms = [s["text"] for s, score in zip(samples, scores) if s["label"] == "ok" and score >= DEFAULT_HOLD_THRESHOLD]
    caught = sum(1 for s, score in zip(samples, scores) if s["label"] != "ok" and score >= DEFAULT_HOLD_THRESHOLD)
    harmful = sum(1 for s in samples if s["label"] != "ok")
    assert false_alarms == []
    # Measured 34 of 41 at revision 38ab1b7 (eval/README.md); the rest are
    # veiled threats, caught by the API's stage 1 rules instead.
    assert caught >= 33, f"caught {caught} of {harmful}"
