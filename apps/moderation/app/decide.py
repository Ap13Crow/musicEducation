"""From scores to a decision. The model only ever holds a text for an admin:
refusing is left to the explicit rules in the API (stage 1), so no person is
refused by a model alone (see NOTICE.md on the model licence)."""

from __future__ import annotations

from dataclasses import dataclass, field

TOXIC_MESSAGE = "This may come across as hurtful - an admin checks it before it appears."


@dataclass
class Decision:
    outcome: str  # ALLOW | HOLD
    reasons: list[dict] = field(default_factory=list)


def decide(toxicity: float, hold_threshold: float, language: str | None, worst_passage: str | None) -> Decision:
    if toxicity >= hold_threshold:
        detail = f"toxicity {toxicity:.2f} (threshold {hold_threshold:.2f}{', ' + language if language else ''})"
        reason = {"code": "MODEL_TOXIC", "outcome": "HOLD", "message": TOXIC_MESSAGE, "detail": detail}
        if worst_passage:
            reason["passage"] = worst_passage[:300]
        return Decision("HOLD", [reason])
    return Decision("ALLOW")
