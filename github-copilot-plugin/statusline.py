#!/usr/bin/env python3
import json
import math
import os
import re
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import urlopen
from uuid import UUID

PRICE_URL = "https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/models-and-pricing.yml"
PRICE_FILE = "cache-maxxing-prices.yml"
PRICE_LIMIT = 128 * 1024
AIC_PER_USD = 100  # GitHub Copilot billing: 1 AIC = $0.01 USD.


def price_rows(source):
    if "# Prices are per 1 million tokens." not in source.splitlines():
        return
    for item in re.split(r"(?m)^- ", source)[1:]:
        row = {key: value.strip().strip("'\"") for key, value in
               re.findall(r"(?m)^(?:  )?([a-z_]+): ([^\r\n]+)", item)}
        model = row.get("model", "").lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9 .-]*", model):
            continue
        prices = (row.get("cached_input", ""), row.get("cache_write", "Not applicable"))
        if prices[1] == "Not applicable":
            prices = (prices[0], row.get("input", ""))
        if not all(re.fullmatch(r"\$[0-9]{1,6}(?:\.[0-9]{1,6})?", price) for price in prices):
            continue
        minimum, maximum = 0, math.inf
        threshold = row.get("threshold", "Not applicable")
        if threshold != "Not applicable":
            bound = re.fullmatch(r"([≤>])\s*([0-9]{1,6})K", threshold)
            if not bound:
                continue
            if bound[1] == "≤":
                maximum = int(bound[2]) * 1000
            else:
                minimum = int(bound[2]) * 1000 + 1
        yield "-".join(model.split()), minimum, maximum, *(float(price[1:]) * AIC_PER_USD for price in prices)


def local_prices(path):
    try:
        with path.open("rb") as stream:
            return stream.read(PRICE_LIMIT).decode("utf-8")
    except (OSError, UnicodeError):
        return ""


def refresh_prices(home):
    with urlopen(PRICE_URL, timeout=8) as response:
        data = response.read(PRICE_LIMIT + 1)
    if len(data) > PRICE_LIMIT or not any(price_rows(data.decode("utf-8"))):
        raise ValueError("GitHub pricing table could not be read")
    home.mkdir(parents=True, exist_ok=True)
    stream = NamedTemporaryFile(dir=home, delete=False)
    temporary = Path(stream.name)
    try:
        with stream:
            stream.write(data)
        temporary.replace(home / PRICE_FILE)
    finally:
        temporary.unlink(missing_ok=True)


def recent(path, seconds):
    try:
        return path.stat().st_mtime >= time.time() - seconds
    except OSError:
        return False


def maybe_refresh_prices(home):
    if os.getenv("COPILOT_PROVIDER_BASE_URL") or os.getenv("COPILOT_OFFLINE", "").lower() in ("true", "1"):
        return
    attempt = home / f".{PRICE_FILE}.attempt"
    try:
        if recent(home / PRICE_FILE, 86_400) or recent(attempt, 3600):
            return
        home.mkdir(parents=True, exist_ok=True)
        attempt.touch()
        subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--refresh-prices"],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    except OSError:
        pass


def object_or_empty(value):
    return value if isinstance(value, dict) else {}


def cache_window(home, session, model):
    if not isinstance(session, str) or not model:
        return None
    try:
        journal = home / "session-state" / str(UUID(session)) / "events.jsonl"
        with journal.open("rb") as stream:
            start = max(0, stream.seek(0, os.SEEK_END) - 512 * 1024)
            stream.seek(start)
            lines = stream.read(512 * 1024).split(b"\n")
    except (OSError, ValueError):
        return None
    for line in reversed(lines[bool(start):-1]):
        if b'"session.usage_checkpoint"' not in line and b'"session.compaction_complete"' not in line:
            continue
        try:
            event = object_or_empty(json.loads(line))
        except (ValueError, RecursionError):
            continue
        if event.get("agentId"):
            continue
        if event.get("type") == "session.compaction_complete":
            return None
        if event.get("type") != "session.usage_checkpoint":
            continue
        states = object_or_empty(event.get("data")).get("modelCacheState")
        if not isinstance(states, list):
            return None
        for state in map(object_or_empty, states):
            if state.get("modelId") == model and isinstance(expiry := state.get("cacheExpiresAt"), str):
                try:
                    date = datetime.fromisoformat(expiry[:-1] + "+00:00" if expiry.endswith("Z") else expiry)
                    if date.tzinfo is None:
                        return None
                    ttl = state.get("cacheTtlSeconds")
                    return date.timestamp(), ttl if type(ttl) is int and ttl > 0 else None
                except (ValueError, OverflowError, OSError):
                    return None
        return None
    return None


def wakeup_badge(home, session, now):
    if not isinstance(session, str):
        return None
    try:
        path = home / "cache-maxxing-wakeup" / f"{UUID(session)}.json"
        with path.open("rb") as stream:
            state = object_or_empty(json.loads(stream.read(4096)))
    except (OSError, ValueError, RecursionError):
        return None
    if state.get("enabled") is not True:
        return None
    until, used, limit = state.get("until"), state.get("used"), state.get("max")
    if type(until) in (int, float):
        minutes = math.ceil((until - now * 1000) / 60_000)
        if minutes <= 0:
            return None
        return f"Wakeup {minutes // 60}h{minutes % 60:02} left" if minutes >= 60 else f"Wakeup {minutes}m left"
    if type(limit) is int and type(used) is int and 0 <= used < limit:
        return f"Wakeup {limit - used}/{limit}"
    return None


def token_count(value):
    return value if type(value) is int and 0 <= value < 10**15 else None


def credits(value):
    amount = "<0.01" if 0 < value < .01 else f"{value:.2f}".rstrip("0").rstrip(".")
    return f"{amount} AIC"


def render(status, home, now):
    model_info = object_or_empty(status.get("model"))
    model = model_info.get("id")
    model = model if isinstance(model, str) else ""
    context = object_or_empty(status.get("context_window"))
    expiry, ttl = cache_window(home, status.get("session_id"), model) or (None, None)
    remaining = expiry - now if expiry is not None else None
    expired = remaining is not None and remaining <= 0
    timer, color = "TTL unknown", None
    if expired:
        timer, color = "expired", 31
    elif remaining is not None:
        mins, secs = divmod(math.ceil(remaining), 60)
        timer = f"~{mins:02}:{secs:02} left"
        if ttl is not None and remaining * 5 < ttl:
            color = 33
    text = f"Cache {timer}"
    size = token_count(context.get("current_context_tokens"))
    if size and model and not model_info.get("auto_tier") and not os.getenv("COPILOT_PROVIDER_BASE_URL"):
        catalog = home / PRICE_FILE
        for model_id, minimum, maximum, hit, cold in price_rows(local_prices(catalog)):
            if model == model_id and minimum <= size <= maximum:
                warm_price = f"{credits(size * hit / 1e6)} hit"
                cold_price = f"{credits(size * cold / 1e6)} cold"
                price = cold_price if expired else warm_price
                if remaining is None:
                    price += f" / {cold_price}"
                text += f" · Input ≈ {price}"
                if not recent(catalog, 86_400):
                    text += " · rates stale"
                break
    if badge := wakeup_badge(home, status.get("session_id"), now):
        text += f" · {badge}"
    return f"\x1b[{color}m{text}\x1b[0m" if color and not os.getenv("NO_COLOR") else text


if __name__ == "__main__":
    home = Path(os.environ.get("COPILOT_HOME") or Path.home() / ".copilot").expanduser()
    if sys.argv[1:] == ["--refresh-prices"]:
        try:
            refresh_prices(home)
        except (OSError, ValueError) as error:
            sys.exit(f"Could not update Copilot prices: {error}")
        sys.exit(0)
    try:
        status = json.loads(sys.stdin.buffer.read(65_536))
    except (ValueError, RecursionError):
        status = {}
    if isinstance(status, dict) and status:
        print(render(status, home, time.time()))
        maybe_refresh_prices(home)
