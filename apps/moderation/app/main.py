"""Moderation service, stage 2 of the blog's content filter
(docs/plans/blog.md). Internal only: the API calls it after its own regex
rules (stage 1). It returns a toxicity score from an open-source classifier
running on our CPU, the language, a decision (ALLOW or HOLD - never BLOCK),
and where links really lead.

    POST /v1/check  {text, links?, holdThreshold?}
    GET  /healthz   process is up
    GET  /readyz    model loaded
"""

from __future__ import annotations

import os
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import config
from .classifier import Classifier, passages
from .decide import decide
from .language import detect_language
from .links import resolve_links, system_resolver


class CheckRequest(BaseModel):
    text: str = Field(max_length=config.MAX_TEXT_CHARS)
    links: list[str] = Field(default_factory=list, max_length=20)
    holdThreshold: float | None = Field(default=None, ge=0.5, le=0.99)


def load_classifier() -> Classifier:
    from .classifier import TransformersClassifier

    return TransformersClassifier(config.MODEL_DIR)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if getattr(app.state, "classifier", None) is None and os.environ.get("MODERATION_SKIP_MODEL") != "1":
        app.state.classifier = load_classifier()
    yield


app = FastAPI(title="MyMusic.Coach moderation", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.state.classifier = None
app.state.resolver = system_resolver
app.state.transport = None


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/readyz")
def readyz(request: Request):
    classifier = request.app.state.classifier
    if classifier is None:
        return JSONResponse({"ready": False}, status_code=503)
    return {"ready": True, "model": classifier.name, "revision": classifier.revision}


@app.post("/v1/check")
async def check(body: CheckRequest, request: Request):
    classifier: Classifier | None = request.app.state.classifier
    if classifier is None:
        return JSONResponse({"error": "model not loaded"}, status_code=503)
    started = time.perf_counter()
    threshold = body.holdThreshold if body.holdThreshold is not None else config.DEFAULT_HOLD_THRESHOLD
    parts = passages(body.text)
    scores = classifier.scores(parts) if parts else []
    worst_index = max(range(len(scores)), key=scores.__getitem__) if scores else None
    toxicity = scores[worst_index] if worst_index is not None else 0.0
    language = detect_language(body.text)
    decision = decide(toxicity, threshold, language, parts[worst_index] if worst_index is not None and len(parts) > 1 else None)
    links = await resolve_links(body.links, request.app.state.resolver, request.app.state.transport)
    return {
        "outcome": decision.outcome,
        "reasons": decision.reasons,
        "toxicity": round(toxicity, 4),
        "passages": len(parts),
        "language": language,
        "languageSupported": language in config.MODEL_LANGUAGES if language else None,
        "links": [link.as_dict() for link in links],
        "model": {"name": classifier.name, "revision": classifier.revision},
        "ms": round((time.perf_counter() - started) * 1000),
    }
