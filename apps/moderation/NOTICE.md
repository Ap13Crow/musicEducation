# Moderation service - model and licence

**Model:** [textdetox/xlmr-large-toxicity-classifier-v2](https://huggingface.co/textdetox/xlmr-large-toxicity-classifier-v2)
at revision `38ab1b77bd3ff7779777cfa5cda203d9912b14b9`, an XLM-RoBERTa large model
fine-tuned for binary toxicity classification in 15 languages, including English,
German, French and Italian.

**Licence:** CreativeML Open RAIL++-M (`openrail++`). It allows commercial use and
comes with use-based restrictions (Attachment A of the licence). These restrictions
also apply to anyone we pass the model on to. The relevant one for us forbids
"fully automated decision making that adversely impacts an individual's legal rights
or otherwise creates or modifies a binding, enforceable obligation".

**How we use it:**
- The model runs on our own CPU, inside our cluster, with no network route to it
  except from the API.
- No user text is sent anywhere else or used for training.
- The model can only **hold** a text for an administrator. A person decides
  whether to release or remove it.
- Refusing a text outright is left to explicit, reviewable rules in the API
  (stage 1, `apps/api/src/lib/contentFilter.ts`).
- We do not distribute the model. The image is private.

**Why this model:** see [eval/README.md](eval/README.md).
