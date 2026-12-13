import os

os.environ.setdefault("MODERATION_SKIP_MODEL", "1")

import pytest
from fastapi.testclient import TestClient

from app.main import app


class FakeClassifier:
    """Scores by marker words, so the decision logic is tested without the model."""

    name = "fake"
    revision = "test"
    MARKERS = {"loser": 0.97, "idiot": 0.91, "sick": 0.72, "meh": 0.55}

    def __init__(self):
        self.calls: list[list[str]] = []

    def scores(self, passages):
        self.calls.append(list(passages))
        return [max([v for k, v in self.MARKERS.items() if k in p.lower()], default=0.02) for p in passages]


@pytest.fixture
def classifier():
    return FakeClassifier()


@pytest.fixture
def client(classifier):
    app.state.classifier = classifier
    with TestClient(app) as test_client:
        yield test_client
    app.state.classifier = None
    app.state.transport = None
    from app.links import system_resolver

    app.state.resolver = system_resolver
