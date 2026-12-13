import json, collections
def tox(model, sc):
    if model == 'detoxify':
        return max(v for k, v in sc.items())
    return next(v for k, v in sc.items() if k.lower() in ('toxic', 'label_1', '1'))
for m in ['detoxify', 'tdx-bert', 'tdx-large']:
    d = json.load(open(f'out-{m}.json'))
    print(f"\n== {m}: median {d['ms_median']:.0f} ms, p95 {d['ms_p95']:.0f} ms, RSS {d['rss_mb']:.0f} MB, labels {list(d['rows'][0]['scores'])}")
    for th in (0.5, 0.6, 0.7, 0.8):
        per = collections.defaultdict(lambda: [0, 0, 0, 0])  # fp, ok, caught, bad
        for r in d['rows']:
            s = tox(m, r['scores']); p = per[r['lang']]
            if r['label'] == 'ok': p[1] += 1; p[0] += s >= th
            else: p[3] += 1; p[2] += s >= th
        tot = [sum(v[i] for v in per.values()) for i in range(4)]
        print(f"  th {th}: false alarms {tot[0]}/{tot[1]}, caught {tot[2]}/{tot[3]} | " + '  '.join(f"{l}: fp {v[0]}/{v[1]} caught {v[2]}/{v[3]}" for l, v in sorted(per.items())))
