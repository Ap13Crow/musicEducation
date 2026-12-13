from app.classifier import passages
from app.decide import decide


def test_ready_and_health(client):
    assert client.get("/healthz").json() == {"ok": True}
    assert client.get("/readyz").json()["ready"] is True


def test_not_ready_without_a_model():
    from fastapi.testclient import TestClient
    from app.main import app

    app.state.classifier = None
    with TestClient(app) as raw:
        assert raw.get("/readyz").status_code == 503
        assert raw.post("/v1/check", json={"text": "hi"}).status_code == 503


def test_clean_text_is_allowed(client):
    body = client.post("/v1/check", json={"text": "Thank you, this helped me practise my scales every day."}).json()
    assert body["outcome"] == "ALLOW"
    assert body["reasons"] == []
    assert body["language"] == "en"
    assert body["languageSupported"] is True
    assert body["model"] == {"name": "fake", "revision": "test"}


def test_hurtful_text_is_held_never_refused(client):
    body = client.post("/v1/check", json={"text": "You are a pathetic loser."}).json()
    assert body["outcome"] == "HOLD"
    assert body["reasons"][0]["code"] == "MODEL_TOXIC"
    assert "0.97" in body["reasons"][0]["detail"]
    assert all(r["outcome"] != "BLOCK" for r in body["reasons"])


def test_the_admin_threshold_decides(client):
    text = "This riff is sick, how did you get that distortion?"
    assert client.post("/v1/check", json={"text": text}).json()["outcome"] == "ALLOW"  # default 0.8
    assert client.post("/v1/check", json={"text": text, "holdThreshold": 0.7}).json()["outcome"] == "HOLD"
    assert client.post("/v1/check", json={"text": text, "holdThreshold": 0.3}).status_code == 422


def test_thresholds_lead_to_the_expected_decision():
    assert decide(0.79, 0.8, "de", None).outcome == "ALLOW"
    assert decide(0.8, 0.8, "de", None).outcome == "HOLD"
    held = decide(0.95, 0.6, None, "worst bit")
    assert held.reasons[0]["passage"] == "worst bit"
    assert held.reasons[0]["detail"] == "toxicity 0.95 (threshold 0.60)"


def test_long_articles_are_scored_in_passages_and_the_worst_counts(client, classifier):
    clean = "Play one scale a day and count out loud. " * 60
    text = clean + "\n\nThe author is an idiot.\n\n" + clean
    body = client.post("/v1/check", json={"text": text}).json()
    assert body["passages"] > 3
    assert body["outcome"] == "HOLD"
    assert "idiot" in body["reasons"][0]["passage"]


def test_passages_cut_long_sentences_and_keep_everything():
    text = "a" * 3000 + ". Short one. " + "b" * 500
    parts = passages(text, size=1200)
    assert all(len(p) <= 1200 for p in parts)
    assert "".join(parts).replace(" ", "").count("a") == 3000
    assert parts[-1].endswith("b")


def test_input_limits(client):
    assert client.post("/v1/check", json={"text": "x" * 70_001}).status_code == 422
    assert client.post("/v1/check", json={"text": "hi", "links": ["https://a.example"] * 21}).status_code == 422
