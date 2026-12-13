# Choosing the classifier (blog slice 3, 2026-12-13)

`samples.jsonl` has 81 comments in English, German, French and Italian, each
written for a music platform:
- **40 acceptable:** praise, harsh but fair criticism of a recording, music slang
  ("killer solo", "this riff is sick", "Mordballade"), and mild swearing;
- **25 toxic:** insults and harassment;
- **16 severe:** threats and attacks on people for who they are.

The candidates ran on 2 CPU cores (`evaluate.py`, `compare.py`; Python 3.12,
torch 2.5.1 CPU, transformers 4.46.3). At a hold threshold of 0.8:

| Model | Licence | Caught (of 41) | False alarms (of 40) | German caught | Time per text | Memory |
|---|---|---|---|---|---|---|
| Detoxify `multilingual` (XLM-R base) | Apache-2.0 | 23 | 2 | 1 of 10 | ~30 ms | 1.4 GB |
| TextDetox multilingual BERT | OpenRAIL++ | 19 | 2 | 4 of 10 | ~30 ms | 0.7 GB |
| **TextDetox XLM-R large v2** | OpenRAIL++ | **34** | **0** | **7 of 10** | ~100 ms | 1.8 GB |

At 0.6 the large model catches one more text (35) but holds "This riff is
sick" (0.72). We therefore start at 0.8; admins can change it.

**What it misses:**
- Veiled threats without rude words: "I know where you teach. Wait until I find
  you after class." (all four languages), and "Someone should break your hands"
  (0.47 to 0.52). These are now stage 1 rules in the API.
- "Geh woanders heulen. Dein Spiel ist ein Witz und du auch." (0.02). This is
  a known gap.

**Decision:** TextDetox XLM-R large v2. It is the only candidate that works in
German, and it has no false alarms on our set. Its speed and memory are fine
for comments and articles. Licence notes are in [../NOTICE.md](../NOTICE.md).
The real-model test (`tests/test_model.py`) re-checks this bar in every image
build.

**Re-running:**

```
docker build -t modeval -f - . <<'X'
FROM python:3.12.8-slim
RUN pip install torch==2.5.1 --index-url https://download.pytorch.org/whl/cpu && pip install transformers==4.46.3 sentencepiece==0.2.0 detoxify==0.5.2 psutil==6.1.0
X
docker run --rm -v $PWD:/w -w /w modeval python evaluate.py tdx-large > out-tdx-large.json
```
