"""Language detection, so the record shows which language a text was in and
whether the classifier knows it."""

from __future__ import annotations

import re

from langdetect import DetectorFactory, LangDetectException, detect_langs

DetectorFactory.seed = 0  # deterministic results
_LETTERS = re.compile(r"[^\W\d_]", re.UNICODE)


def detect_language(text: str) -> str | None:
    if len(_LETTERS.findall(text)) < 12:
        return None
    try:
        best = detect_langs(text[:5_000])[0]
    except LangDetectException:
        return None
    return best.lang if best.prob >= 0.7 else None
