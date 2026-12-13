"""The toxicity classifier, run on our own CPU. No text leaves the server."""

from __future__ import annotations

import re
from typing import Protocol, Sequence

from . import config


class Classifier(Protocol):
    name: str
    revision: str

    def scores(self, passages: Sequence[str]) -> list[float]:
        """Probability that each passage is toxic, 0..1."""


_SENTENCE_END = re.compile(r"(?<=[.!?…])\s+|\n+")


def passages(text: str, size: int = config.PASSAGE_CHARS, limit: int = config.MAX_PASSAGES) -> list[str]:
    """Splits a text into passages of about `size` characters at sentence or
    line ends (a long sentence is cut hard), so every part of a long article
    is scored and one hurtful paragraph is not diluted by the rest."""
    parts = [p.strip() for p in _SENTENCE_END.split(text) if p and p.strip()]
    out: list[str] = []
    current = ""
    for part in parts:
        while len(part) > size:
            if current:
                out.append(current)
                current = ""
            out.append(part[:size])
            part = part[size:]
        if current and len(current) + 1 + len(part) > size:
            out.append(current)
            current = part
        else:
            current = f"{current} {part}".strip()
    if current:
        out.append(current)
    return out[:limit]


class TransformersClassifier:
    """XLM-RoBERTa sequence classifier loaded from a local directory (the
    image bakes the weights in; the service never downloads anything)."""

    def __init__(self, model_dir: str = config.MODEL_DIR) -> None:
        import torch
        from transformers import AutoModelForSequenceClassification, AutoTokenizer

        torch.set_num_threads(int(__import__("os").environ.get("MODERATION_THREADS", "2")))
        self._torch = torch
        self._tokenizer = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
        self._model = AutoModelForSequenceClassification.from_pretrained(model_dir, local_files_only=True).eval()
        labels = {v.lower(): int(k) for k, v in self._model.config.id2label.items()}
        self._toxic_index = labels.get("toxic", 1)
        self.name = config.MODEL_NAME
        self.revision = config.MODEL_REVISION

    def scores(self, texts: Sequence[str]) -> list[float]:
        out: list[float] = []
        with self._torch.inference_mode():
            for start in range(0, len(texts), config.BATCH_SIZE):
                batch = list(texts[start : start + config.BATCH_SIZE])
                encoded = self._tokenizer(batch, return_tensors="pt", truncation=True, max_length=512, padding=True)
                probabilities = self._torch.softmax(self._model(**encoded).logits, dim=-1)
                out.extend(float(row[self._toxic_index]) for row in probabilities)
        return out
