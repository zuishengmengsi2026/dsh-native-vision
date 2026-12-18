# Native Vision

Give a text-only model native vision: when a message carries an image, the step switches to a vision-capable model you already have configured, so the model reads the picture itself instead of receiving a placeholder.

## What it does

- **Discovers vision models at runtime.** On start it walks every provider registered in `ctx.llm` and collects the models whose `inputModalities` include `image`. No provider name or model ID is hardcoded.
- **Switches only inside the provider you are already using.** If you are on a credit-based relay (Trae, WorkBuddy, and similar), the plugin picks a vision-capable model from that same provider, so the extra call is billed against the same credits and never silently moves to a cash-billed account such as the official DeepSeek one. Within a provider it prefers free tiers, then lightweight "flash" tiers, to keep the cost minimal. If the same provider has no vision model, it does not switch and reports the problem instead of spending your money elsewhere; list routes in `visionModels` to opt into cross-provider fallback explicitly.
- **Only switches to models the picker can show.** The model picker is fed by `modelController.catalog()`, so a route that is absent there would render as a blank name. Candidates are therefore intersected with the picker's own catalog when that service is available, and each switch carries the target model's default `reasoningEffort` so the recorded selection matches a real picker row.
- **Keeps the list fresh.** When providers or model catalogs change (`llm/adapters-updated`, `llm/models-updated`), the candidate list is rebuilt automatically.
- **Prompts native vision first.** A system-prompt section tells the model to read images with its own vision, and to treat OCR as a fallback only.
- **OCR is optional.** If a local Python with `rapidocr` is found, an `ocr_image` tool is registered for the case where the model genuinely cannot read an image. If not found, the tool simply never appears — the rest keeps working.
- **Remembers failures and avoids them.** If the vision model it switched to fails a request, that route is recorded and skipped in later turns. A billing/plan failure (402/403, "paid plan required", out of credits) marks the whole provider as unusable so the plugin never keeps hammering it or drifts to another account to spend your money. The failing turn reports the real error rather than retrying with a different model, which DSH would not honor anyway.

## When it triggers

- The step contains an image the user just sent; or
- The user sent an image earlier in this session and the current text mentions an image ("this picture", "the screenshot", and similar).

## Install

```bash
# from npm
dsh plugin --profile desktop add dsh-native-vision

# or straight from the repository
dsh plugin --profile desktop add github:zuishengmengsi2026/dsh-native-vision
```

Then restart DSH once. The plugin card appears in Settings, where every option can be changed without editing YAML.


## Requirements

- A DSH with at least one provider that advertises a model with `image` in `inputModalities`.
- Nothing else. `tools`, `systemPrompt`, and `attachments` are all optional services: missing any of them only disables the corresponding extra.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set `false` to disable the plugin entirely. |
| `restoreModel` | `true` | Switch back to the original model when the turn ends. Set `false` to stay on the vision model. |
| `visionModels` | auto | Manual priority list of `provider:model` routes. Overrides auto-discovery, and is the only way to opt into cross-provider vision routes. Entries that turn out not to accept images are skipped. |
| `crossProvider` | `false` | Allow borrowing another provider's vision model when the current provider has none. Off by default so no other provider's bill is ever touched silently. |
| `ocrTool` | `true` | Probe for local Python + rapidocr and register `ocr_image` when found. |
| `ocrPython` | auto | Explicit Python executable for OCR. |
| `ocrTimeoutMs` | `60000` | OCR subprocess timeout. |

These fields are rendered on the plugin card in Settings, so no YAML editing is required. If `@deepseek-ai/schemastery` is not resolvable in the runtime, the plugin degrades to "no config schema": settings still apply, only the form fields are missing.

## Notes and limitations

- Switching happens on `agent/inbox/claimed`, which is before the step fixes its model and projects images. That ordering is what makes the picture survive.
- Only steps that involve an image pay the extra discovery wait; other steps are untouched.
- Billing follows the switched-to model, because the switch goes through the official model selection path and the request header records the model actually used. The plugin only ever switches within your current provider, so a credit-based relay stays on credits.
- OCR reads the most recent image the *user* sent in the session. Images the model renders itself (for example from a PDF) are not reachable by `ocr_image`; the model's own vision handles those.
- Switching is durable, as DSH records model choices in the session log. By default (`restoreModel: true`) the previous model is selected again when the turn ends, but only if the session is still on the model this plugin chose — a manual change by the user is never overridden.

## OCR setup (optional)

```bash
pip install rapidocr onnxruntime
```

Without it the plugin still works — the `ocr_image` tool is simply not registered.
