# pi-refuseless-tether

Use your Refuseless API key in [Pi](https://pi.dev) through the Refuseless API; Pi runs your tools and keeps your history, with Pi's exact system prompt.

## How it works

- **Client:** Uses the Refuseless API.
- **Access:** Uses your Refuseless API key.
- **System prompt:** Preserves Pi's system prompt text byte for byte.
- **Tools:** Pi runs your tools.
- **History:** Pi keeps your conversation history.

This is a native Pi provider, not a coding-client relay. Pi sends the system prompt and conversation through its OpenAI-compatible provider interface. The live catalog, credits and costs are visible in Pi.

## Install

Requires Node.js 22.12+ (22 line) or 24+, Pi 1.10.0 or newer, and a Refuseless API key. Requests use your Refuseless account.

```sh
pi install npm:pi-refuseless-tether
```

In Pi, open `/login`, pick **Refuseless API key**, and paste your key. The provider checks the key before Pi saves it. To supply the key through your environment instead, set `REFUSELESS_API_KEY`.

In an online Pi session, run `/refuseless refresh`, then choose **Refuseless** in `/model`. Early CLI lookups such as `--list-models` may run before discovery. The provider ID is `refuseless`, not the npm package name.

## Models, effort, and credits

- **Models come from your key.** Core tags the catalog for that key. A matching key verifies restored rows; a different key hides them. Without a key, provisional rows can still appear. Provisional models can’t send until a refresh verifies the key. Verified models need no extra catalog request unless the latest list omitted the ID or Refuseless rejected it as missing. If the key changes at send time, Pi refuses the request and rechecks the catalog. See [Pi and core limits](DETAILS.md#admission-and-picore-limits).
- **Refresh names changes.** Background updates never shrink the same key's list. A successful `/refuseless refresh` follows the complete live list, even if empty, and names removals. A billing fallback or malformed reply cannot replace known rows.
- **Effort follows the selected model.** Shift+Tab cycles the levels the model accepts. Where the model supports `off`, the provider sends it explicitly.
- **Costs use the catalog's rates.** Pi accounts for cached input and any reported long-context tier. Missing pricing means the cost is unknown, not that inference is free.
- **Credits are visible in Pi.** The footer shows this key's available credit while you're on a Refuseless model, and says when a key spending cap, not the account balance, is the limit. Run `/refuseless` for the account and key separately, catalog verification and the current model’s prices, or `/tether-usage` to see it beside other tethers. Plan allowances and promo credits aren't reported, so they show as unknown, not zero. A low-credit estimate warns without blocking the request.

## Limits

Between catalogue refreshes, a model Refuseless reprices is used at its new price; the next refresh updates the shown price.

## Moving from `models.json`

If your Pi configuration already contains a `refuseless` entry in `models.json`, back up the file and remove that entry before reloading Pi. The route is fixed to `https://api.refuseless.com/v1`; detectable provider overrides are refused, not followed. Leave other providers as they are.

[Provider details](DETAILS.md) · [Issues](https://github.com/kyraneth/pi-refuseless/issues) · [MIT License](LICENSE). Not affiliated with Refuseless.
