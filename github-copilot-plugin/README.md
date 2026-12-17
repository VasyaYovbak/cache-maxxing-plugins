# Copilot CLI cache status line

Status line with cache countdown, cache usage, and an AIC estimate of the next call's input cost. Read-only: no model calls. The only network request is a periodic download of GitHub's public pricing table, which sends no Copilot credentials or session data. The optional [auto-wakeup extension](#auto-wakeup-extension) is separate and does send requests.

    Cache ~03:42 left · Input ≈ 0.48 AIC hit

## Agent install

1. Requires Python 3.9+ and Copilot CLI 1.0.76+ (for timer refresh). Tested with Copilot CLI 1.0.120 on macOS.
2. Get the absolute path: `realpath statusline.py`, and `chmod +x statusline.py` if needed.
3. Merge into `~/.copilot/settings.json` (or `$COPILOT_HOME/settings.json`), keeping existing keys. If you already have a custom status line, keep a copy of its configuration first:
   ````json
   { "statusLine": { "type": "command", "command": "/absolute/path/to/statusline.py", "refreshInterval": 1 },
     "footer": { "showCustom": true } }
   ````
4. Restart Copilot CLI. If the line is hidden, enable **custom** in `/statusline`. To disable it, turn that item off or remove the `statusLine` entry.

Tests: `PYTHONDONTWRITEBYTECODE=1 python3 test_statusline.py`. Options: `COPILOT_OFFLINE=true` disables automatic price fetches; `NO_COLOR=1` disables colors; `./statusline.py --refresh-prices` refreshes now.

## Pricing refresh

The first usable status tick kicks off a background fetch of [GitHub Docs' source YAML](https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/models-and-pricing.yml), then refreshes it at most once every 24 hours after a successful download. The status line reads the local copy, so the timer never waits for the network. Until the first fetch succeeds, it shows cache stats without a price. Failed refreshes keep the last good rates (marked **rates stale**) and retry no sooner than an hour later.

## What the numbers mean

- **Timer:** uses the selected model's last known expiry from Copilot's local session checkpoint. The row is yellow below 20% of the reported TTL and red after expiry. It is not a cache-hit guarantee. If the provider doesn't report an expiry, or the checkpoint isn't in the most recent 512 KiB of the session journal, it shows **TTL unknown**. The journal format is internal to Copilot and may change.
- **Input:** applies [GitHub's list prices](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) to Copilot's current context size and converts the listed rates to GitHub AI Credits (AIC) at the published rate of 1 AIC = $0.01 USD. `hit` assumes all of that context is read from cache; `cold` assumes a full cache write (or normal input if there is no listed write price). The row shows `hit` while the cache is warm, `cold` after expiry, and both when expiry is unknown. Long-context tiers from the pricing table apply. Real calls may mix all three rates. The estimate excludes your unsent draft, output, tool follow-ups, and account allowances. It is an estimate based on public rates, not a quote for your account or a conversion to legacy premium requests. Prices are omitted when the model or rates aren't known, when Auto routing is reported, or when an environment-configured custom provider is detected.

## Check

`PYTHONDONTWRITEBYTECODE=1 python3 test_statusline.py` exercises the 20% warning, expiry, color opt-out, unknown-TTL fallback, long-context pricing in AIC, and the wakeup badge using a temporary session journal and pricing fixture.

## Auto-wakeup extension

`/auto-cache-wakeup` keeps the cache warm while you are away. About 10 seconds before Copilot's reported expiry it sends a short `hi` (shown as `hi (cache wakeup)`), so the provider refreshes the same prefix. Each wakeup is a real request and is billed like one.

| Command | Effect |
| --- | --- |
| `/auto-cache-wakeup` | Turn on with 10 wakeups, or turn off if already on |
| `/auto-cache-wakeup 3` | Turn on with 3 wakeups (max 50) |
| `/auto-cache-wakeup 1h`, `90m` | Keep the cache warm for that long after your last message (max 8h) |
| `/auto-cache-wakeup off` | Turn off |

A message you type restarts the budget: the count from zero, or the window from now. Wakeups are skipped while a turn runs and for caches longer than 2 hours. The status line shows `Wakeup 7/10` or `Wakeup 45m left`. State lives in memory; restarting Copilot CLI turns it off.

**Choosing a cache lifetime.** Copilot CLI picks the TTL itself (5 minutes for Claude, 30 minutes for some other models; the status line shows what was reported), and extensions cannot rewrite model requests, so a real `1h` TTL like the OpenCode plugin's `cache-1h` is not possible here. The window form is the substitute: `/auto-cache-wakeup 1h` on a 5-minute cache sends about 12 cheap cache reads instead of one pricier 1-hour write.

### Agent install

1. Requires Copilot CLI 1.0.120+ with extensions enabled: run `/settings experimental on` once, or start with `copilot --experimental`.
2. Link the folder into your personal extensions directory (keeps the repo as the source of truth):
   ````sh
   mkdir -p ~/.copilot/extensions
   ln -s "$(realpath auto-cache-wakeup)" ~/.copilot/extensions/auto-cache-wakeup
   ````
   Use `$COPILOT_HOME/extensions` if `COPILOT_HOME` is set. Run from this folder.
3. Restart Copilot CLI and answer **Yes, and always allow** to `Launch extension "auto-cache-wakeup"?`.
4. Check: `/extensions manage` lists it as running, and `/auto-cache-wakeup` appears in slash-command completion.
5. Optional: install the status line above to see the wakeup badge.

Tests: `node auto-cache-wakeup/test.mjs` (Node 20+). To uninstall, remove the `~/.copilot/extensions/auto-cache-wakeup` link.
