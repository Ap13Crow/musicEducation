import json, sys, time, os, psutil, statistics
import torch
torch.set_num_threads(2)
samples = [json.loads(l) for l in open(__import__('os').environ.get('SAMPLES', 'samples.jsonl'))]
which = sys.argv[1]
proc = psutil.Process()

if which == 'detoxify':
    from detoxify import Detoxify
    model = Detoxify('multilingual', device='cpu')
    def score(text):
        s = model.predict(text)
        return {k: float(v) for k, v in s.items()}
else:
    from transformers import AutoTokenizer, AutoModelForSequenceClassification
    name = {'tdx-large': 'textdetox/xlmr-large-toxicity-classifier-v2', 'tdx-bert': 'textdetox/bert-multilingual-toxicity-classifier'}[which]
    tok = AutoTokenizer.from_pretrained(name)
    model = AutoModelForSequenceClassification.from_pretrained(name).eval()
    labels = model.config.id2label
    def score(text):
        with torch.no_grad():
            enc = tok(text, return_tensors='pt', truncation=True, max_length=512)
            p = torch.softmax(model(**enc).logits, dim=-1)[0]
        return {labels[i]: float(p[i]) for i in range(len(p))}

score('warm up')
rows, times = [], []
for s in samples:
    t = time.perf_counter(); sc = score(s['text']); times.append((time.perf_counter() - t) * 1000)
    rows.append({**s, 'scores': sc})
print(json.dumps({'model': which, 'ms_median': statistics.median(times), 'ms_p95': sorted(times)[int(len(times) * .95)], 'rss_mb': proc.memory_info().rss / 2**20, 'rows': rows}))
