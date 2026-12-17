import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from statusline import PRICE_FILE, render


os.environ.pop("COPILOT_PROVIDER_BASE_URL", None)
os.environ.pop("NO_COLOR", None)

with TemporaryDirectory() as path:
    home = Path(path)
    (home / PRICE_FILE).write_text("""# Prices are per 1 million tokens.
- model: GPT-6.2 Sol
  threshold: '≤ 272K'
  input: $2.00
  cached_input: $0.12
  cache_write: $2.60
- model: "GPT-6.2 Sol"
  threshold: '> 272K'
  input: $4.00
  cached_input: $0.31
  cache_write: $6.50
""", encoding="utf-8")
    session = "a1234567-abcd-4567-abcd-123456789abc"
    journal = home / "session-state" / session / "events.jsonl"
    journal.parent.mkdir(parents=True)
    status = {"session_id": session, "model": {"id": "gpt-6.2-sol"}, "context_window": {
        "current_context_tokens": 300_000,
        "total_cache_read_tokens": 240_000,
        "total_cache_write_tokens": 51_000,
    }}
    state = [{"modelId": "gpt-6.2-sol", "cacheExpiresAt": "2026-12-04T00:01:30.000Z", "cacheTtlSeconds": 300}]
    lines = [json.dumps({"type": "session.usage_checkpoint", "data": {"modelCacheState": s}}) for s in (state, [])]
    now = 1796342400  # 2026-12-04T00:00:00Z
    journal.write_text(lines[0] + "\n" + lines[1][:32])  # In-progress append.
    totals = " · Input ≈ "
    assert render(status, home, now + 30) == "Cache ~01:00 left" + totals + "9.3 AIC hit"
    assert render(status, home, now + 31) == "\x1b[33mCache ~00:59 left" + totals + "9.3 AIC hit\x1b[0m"
    assert render(status, home, now + 90) == "\x1b[31mCache expired" + totals + "195 AIC cold\x1b[0m"
    os.environ["NO_COLOR"] = "1"
    assert render(status, home, now + 90) == "Cache expired" + totals + "195 AIC cold"
    journal.write_text("\n".join(lines) + "\n")
    assert render(status, home, now) == "Cache TTL unknown" + totals + "9.3 AIC hit / 195 AIC cold"
    (home / PRICE_FILE).unlink()
    assert render(status, home, now) == "Cache TTL unknown"
    wakeup = home / "cache-maxxing-wakeup" / f"{session}.json"
    wakeup.parent.mkdir()
    wakeup.write_text(json.dumps({"enabled": True, "used": 3, "max": 10}))
    assert render(status, home, now) == "Cache TTL unknown · Wakeup 7/10"
    wakeup.write_text(json.dumps({"enabled": True, "used": 1, "until": (now + 3900) * 1000}))
    assert render(status, home, now) == "Cache TTL unknown · Wakeup 1h05 left"
    wakeup.write_text(json.dumps({"enabled": False, "used": 0}))
    assert render(status, home, now) == "Cache TTL unknown"
