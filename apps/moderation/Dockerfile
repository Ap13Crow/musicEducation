# Moderation service (stage 2 of the blog's content filter). Build context:
# apps/moderation.  docker build -t mymusiccoach-moderation apps/moderation
#   --target test   also runs pytest, including the real model on eval/samples.jsonl

# 1. The classifier's weights, at a pinned revision (only the files needed
#    for inference - not the 4.5 GB optimizer state).
FROM python:3.12.8-slim AS model
RUN pip install --no-cache-dir huggingface_hub==0.26.5
ARG MODEL_NAME=textdetox/xlmr-large-toxicity-classifier-v2
ARG MODEL_REVISION=38ab1b77bd3ff7779777cfa5cda203d9912b14b9
RUN python -c "from huggingface_hub import snapshot_download; snapshot_download('${MODEL_NAME}', revision='${MODEL_REVISION}', local_dir='/model', allow_patterns=['config.json','model.safetensors','tokenizer.json','tokenizer_config.json','special_tokens_map.json','sentencepiece.bpe.model','README.md'])" \
 && rm -rf /model/.cache

# 2. Runtime: CPU-only PyTorch, no network access to model hubs at runtime.
FROM python:3.12.8-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HOME=/tmp/hf \
    MODERATION_MODEL_DIR=/model OMP_NUM_THREADS=2 MODERATION_THREADS=2
RUN pip install --no-cache-dir torch==2.5.1 --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt /srv/requirements.txt
RUN pip install --no-cache-dir -r /srv/requirements.txt
COPY --from=model /model /model
COPY NOTICE.md /srv/NOTICE.md
COPY app /srv/app
WORKDIR /srv
USER 1000:1000
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-server-header"]

# 3. Tests (not shipped).
FROM runtime AS test
USER root
COPY requirements-dev.txt /srv/requirements-dev.txt
RUN pip install --no-cache-dir -r /srv/requirements-dev.txt
COPY tests /srv/tests
COPY eval /srv/eval
COPY pytest.ini /srv/pytest.ini
USER 1000:1000
RUN MODERATION_MODEL_TESTS_DIR=/model python -m pytest

FROM runtime
