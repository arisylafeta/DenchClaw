import json
import subprocess

import relay_model as rm


def test_the_model_gets_no_tools_and_no_mcp_servers():
    cmd = rm.command()
    assert cmd[cmd.index("--tools") + 1] == "" and "--strict-mcp-config" in cmd and "--no-session-persistence" in cmd
    assert cmd[cmd.index("--setting-sources") + 1] == "user"


def test_env_drops_keys_and_parent_session():
    env = rm.env({"ANTHROPIC_API_KEY": "x", "CLAUDECODE": "1", "PATH": "/bin"})
    assert env == {"PATH": "/bin", "CLAUDE_CONFIG_DIR": "/root/.claude-alex"}


def test_failures_raise_model_call_failed(monkeypatch):
    def fake(stdout, code=0):
        return lambda *a, **k: subprocess.CompletedProcess(a, code, stdout=stdout, stderr="")
    monkeypatch.setattr(rm.subprocess, "run", fake(json.dumps({"result": "[]"})))
    assert rm.ask("p") == "[]"
    for out in (json.dumps({"is_error": True, "result": "limit reached"}), "not json", json.dumps({"result": ""})):
        monkeypatch.setattr(rm.subprocess, "run", fake(out))
        try:
            rm.ask("p")
            raise AssertionError("expected a failure")
        except RuntimeError as exc:
            assert str(exc).startswith("model call failed")
