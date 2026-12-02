# omp-tokenizer-provider

Tokenizer (`tokenizer.id`) provider for [OMP](https://omp.sh): model roster, real prices, context windows and API-key usage.

## Install

```bash
# From GitHub (add #<ref> to pin a tag/commit)
omp plugin install github:zetkey/omp-tokenizer-provider
omp plugin install github:zetkey/omp-tokenizer-provider#v1.0.0

# From a local checkout (symlink, edits are live)
omp plugin link /path/to/omp-tokenizer-provider
```

A GitHub install is a copy: update it by reinstalling (or `omp plugin upgrade`). `link` keeps a live symlink.

Then sign in inside OMP:

```
/login      # pick Tokenizer, paste the tz_… key
```

Or export `TOKENIZER_API_KEY=tz_...` before starting OMP (stored login wins; env is the fallback).

Uninstall: `omp plugin uninstall omp-tokenizer-provider`.

## Required: remove the `tokenizer` block from `models.yml`

An OMP `models.yml` provider with `discovery: openai-models-list` overrides this extension's rows for the same provider id (prices show 0). Comment it out:

```yaml
# ~/.omp/agent/models.yml
# tokenizer:
#   baseUrl: https://tokenizer.id/v1
#   apiKey: tz_...
#   discovery:
#     type: openai-models-list
```

If that was the last provider, keep the file valid with `providers: {}`.

## Data sources

| Endpoint | Used for |
|---|---|
| `/v1/models` | chat model roster |
| `/v1/public/models` | main price + context window source |
| `/v1/pricing` | price fallback (models missing or sold out in the public catalog) |
| `/v1/keys/me/usage` | budget/spend/remaining/percent, balance, tokens, requests |

Costs are USD per 1M tokens. Models with no price in either catalog inherit OMP's bundled catalog values. Capabilities (`input`, `reasoning`, `maxTokens`) are not declared, so OMP also inherits them.

Usage meters: `Budget (<period>)`, `Tokens (<period>)`, `Balance (<type>)`, `Requests (current period)` — with limit, remaining and % used; status `ok` / `warning` (≥90 %) / `exhausted` (≥100 % or `alert`).

## Develop

```bash
bun install
bun run typecheck
bun test
omp models tokenizer -e ./src/extension.ts
```

Discovery is cached 24 h; force it with `omp models refresh`, `/refresh` in OMP, or `omp usage invalidate --provider tokenizer` for usage.

## Notes

- `/v1/pricing` only lists market models; custom models rely on `/v1/public/models` or OMP's catalog.
- Credit can run out per model at the gateway even with a valid key (`402`/`503` are gateway responses, not extension errors).
