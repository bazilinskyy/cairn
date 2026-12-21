"""How tripmail's jobs went, for Cairn's health page and its alert when one keeps failing (jobs.js reads the file):
data/jobs-tripmail.json, {key: {what, ok, at, since, last_ok, error, fix}} with times in ms. "run" is the hourly run."""
import json
import os
import time
from pathlib import Path

CLAUDE_FIX = ("Run `claude setup-token` on any computer and put the token in secret, tripmail section, as "
              "\"claude_token\" (good for a year); or sign in again on this Mac: `claude`, then /login.")


def fix_for(error):
    """What would make a failing Claude call work again, when the error says."""
    text = str(error).lower()
    if any(w in text for w in ("authenticate", "oauth", "not logged in", "/login", "invalid api key")):
        return CLAUDE_FIX
    if "usage limit" in text or "rate limit" in text:
        return "Wait for the plan's usage limit to reset."
    return ""


class Jobs:
    def __init__(self, path, dry=False):
        self.path, self.dry = Path(path), dry

    def _read(self):
        try:
            return json.loads(self.path.read_text()) or {}
        except (OSError, ValueError):
            return {}

    def mark(self, key, what, error=None, fix=""):
        """A run of job key went well (error None) or failed. Nothing is written in a dry run."""
        if self.dry:
            return
        d, now = self._read(), int(time.time() * 1000)
        was = d.get(key) or {}
        if error is None:
            d[key] = {"what": what, "ok": True, "at": now, "last_ok": now}
        else:
            d[key] = {"what": what, "ok": False, "at": now,
                      "since": was["since"] if was.get("ok") is False and was.get("since") else now,
                      "last_ok": was.get("last_ok"), "error": str(error)[-300:], "fix": fix}
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(d, indent=1, ensure_ascii=False))
            os.replace(tmp, self.path)
        except OSError:
            pass  # a status is never a reason to stop
