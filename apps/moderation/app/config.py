"""Settings for the moderation service (docs/plans/blog.md, stage 2)."""

import os

# The classifier chosen in slice 3 on our own sample set (eval/README.md):
# TextDetox XLM-RoBERTa large v2, OpenRAIL++ - see NOTICE.md.
MODEL_NAME = "textdetox/xlmr-large-toxicity-classifier-v2"
MODEL_REVISION = "38ab1b77bd3ff7779777cfa5cda203d9912b14b9"
MODEL_DIR = os.environ.get("MODERATION_MODEL_DIR", "/model")
# Languages the model was trained on (its model card).
MODEL_LANGUAGES = {"en", "fr", "it", "es", "ru", "uk", "tt", "ar", "hi", "ja", "zh", "he", "am", "de"}

# Above this toxicity score a text is held for an admin. The API sends the
# admin's setting with every request; this is only the default.
DEFAULT_HOLD_THRESHOLD = 0.8

# Long articles are scored in passages; the worst passage counts.
PASSAGE_CHARS = 1_200
MAX_PASSAGES = 60
MAX_TEXT_CHARS = 70_000
BATCH_SIZE = 8

# Link check: follow redirects, never read pages.
MAX_LINKS = 5
MAX_REDIRECTS = 5
LINK_TIMEOUT_SECONDS = 3.0
LINK_TOTAL_SECONDS = 6.0
USER_AGENT = "MyMusicCoach-LinkCheck/1.0"
