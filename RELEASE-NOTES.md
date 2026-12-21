# pi-refuseless-tether 0.2.0

The saved model list is now verified against your key on this machine. Credits come through a shared reader, and failed replies get more specific advice. The low-credit warning can use Refuseless's own token count.

## Upgrading from 0.1.x

- **Update Pi first.** This version needs Pi 1.10.0 or newer and Node.js 22.12+ (on the 22 line) or 24+.
- **Sign-in stays as it is.** Your saved Refuseless API key, or `REFUSELESS_API_KEY`, keeps working.
- **The old saved model list is replaced.** You may see "Pi's stored catalog was rejected". The first successful online refresh replaces the 0.1.x list with a new one fetched with your key. Until that succeeds, for example while offline, the notice can recur on later starts.
- **Unverified models wait for a check.** A model shown as unverified for your key can't be used until a refresh confirms it.

## What changed

**Model list.** Pi stores the list for the key that fetched it. If a different key is detected, the old list is hidden. If the key can't be checked, the models may appear as unverified, but they can't be used. Verified models normally need no extra request before sending. A model that a background refresh no longer listed, or that was reported missing, is checked live first. A `model_not_found` reply stops the request and recommends `/refuseless refresh`.

**Credits.** `/refuseless`, `/tether-usage refuseless` and the `provider_allowance` tool share one reading with two rows:
- the account balance and reserves;
- this key's available credit, spend and remaining spending cap.

The footer shows the available credit and flags it when a cap is the limit. Plan allowances and promo credits aren't reported by Refuseless, so they're shown as unknown, not zero.

**Errors.** After a failed reply, the advice follows Refuseless's documented error code:
- a key budget says to raise the budget;
- a daily budget shows its reset time when Refuseless supplies a usable Retry-After header;
- only a real credit shortfall says to top up.

A 429 wait applies only to that model and key.

**Low-credit warning.** The connector asks Refuseless's free token count to estimate the hold when the model's input is priced and either the byte estimate would warn or the prompt includes images. If counting fails, it falls back to the byte estimate. In measurements, the count matched the hold on two models and was 17 tokens below it on a third. The text byte estimate was about 3.5 times high.

The shared pi-tether-core 0.1.6 is now installed with the connector.

**Known Pi limit.** After the list is withdrawn, starting Pi with `--model refuseless/…` reports "model not found" until the list has been fetched again. Start Pi once without `--model`, or run `/refuseless refresh` in a session.
