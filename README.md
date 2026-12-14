# pi-refuseless-tether

Use [Refuseless](https://refuseless.com) models in [Pi](https://pi.dev) with a validated API-key login, a live model catalog, and credit and cost information in Pi.

## Install

Requires Node.js 22 or newer, Pi 1.5.2 or newer, and a Refuseless API key. Requests use your Refuseless account.

```sh
pi install npm:pi-refuseless-tether
```

In Pi, open `/login`, pick **Refuseless API key**, and paste your key. The provider checks the key before Pi saves it. To supply the key through your environment instead, set `REFUSELESS_API_KEY`.

Choose **Refuseless** in `/model`, or use `pi --list-models refuseless` to see the model IDs available to your account. The provider ID is `refuseless`, not the npm package name.

## Models, effort, and credits

- **Models come from your key.** Context, image support, pricing, and available reasoning efforts come from the vendor catalog. Pi caches the list for the key that fetched it, so an offline start can use it; inference still needs network access. Pi doesn't offer that list to a different key (see [details](DETAILS.md) for limits Pi owns). Background updates add models but never remove them; to drop retired models, run `/refuseless refresh` in an online Pi session, which follows Refuseless's answer and names anything it removed. A failed refresh leaves the cached list intact.
- **Effort follows the selected model.** Shift+Tab cycles the levels the model accepts. Where the model supports `off`, the provider sends it explicitly.
- **Costs use the catalog's rates.** Pi accounts for cached input and any reported long-context tier. Missing pricing means the cost is unknown, not that inference is free.
- **Credits are visible in Pi.** The footer shows available credit while you're on a Refuseless model. Run `/refuseless` for the balance and current model's prices. A low-credit estimate warns without blocking the request.

Pi keeps your session and runs its tools. Refuseless serves the model over its API.

## Moving from `models.json`

If your Pi configuration already contains a `refuseless` entry in `models.json`, back up the file and remove that entry before reloading Pi. Otherwise its static model definitions can override this package's catalog entries, and a key or endpoint set there is not one the catalog can follow. Leave other providers as they are.

[Provider details](DETAILS.md) · [Issues](https://github.com/kyraneth/pi-refuseless/issues) · [MIT License](LICENSE). Not affiliated with Refuseless.
