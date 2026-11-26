"""One model call for Relay's scheduled scripts (the scan's summaries and reply checks, the tasks sort).

Claude Code on Alex's plan (his config dir, the model Hermes's default profile ran) with no tools and no MCP servers at
all: the prompts carry outside emails, so the model can only read and answer. Each call is stateless and not saved.
Hermes stopped taking these calls on 24 Nov 2026 (it accepts only its own session sources and no "-t none").
"""
from __future__ import annotations

import json
import os
import subprocess

CLAUDE = os.environ.get("RELAY_CLAUDE", "/root/.local/bin/claude")
CONFIG_DIR = "/root/.claude-alex"
MODEL = "claude-sonnet-5-5"


def command(model: str = MODEL, claude: str = CLAUDE) -> list[str]:
    return [claude, "-p", "--model", model, "--tools", "", "--strict-mcp-config", "--no-session-persistence",
            # Only Alex's user settings: no project rules or allow lists.
            "--setting-sources", "user", "--output-format", "json"]


def env(base: dict[str, str] | None = None) -> dict[str, str]:
    """Alex's login, and no API key or parent session leaking in."""
    out = dict(os.environ if base is None else base)
    for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"):
        out.pop(key, None)
    out["CLAUDE_CONFIG_DIR"] = CONFIG_DIR
    return out


def ask(prompt: str, model: str = MODEL, timeout: int = 600) -> str:
    """The model's reply text. Raises RuntimeError("model call failed: ...") on any failure, as the callers expect."""
    try:
        run = subprocess.run(command(model), input=prompt, text=True, capture_output=True, timeout=timeout, env=env(), cwd="/tmp", check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RuntimeError(f"model call failed: {exc}") from exc
    try:
        out = json.loads(run.stdout)
    except ValueError:
        raise RuntimeError(f"model call failed: {(run.stderr or run.stdout).strip()[-300:]}") from None
    if run.returncode or out.get("is_error") or not out.get("result"):
        raise RuntimeError(f"model call failed: {str(out.get('result') or out.get('subtype') or out)[-300:]}")
    return out["result"]
