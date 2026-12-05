import relay_check_drafts as rc


def test_parse_keeps_four_short_lists_and_sets_the_verdict():
    out = rc.parse('Here you go: {"must_fix": ["Ignores the VAT question"], "to_verify": []}')
    assert out == {"must_fix": ["Ignores the VAT question"], "to_verify": [], "verdict": "check"}
    assert rc.parse('{"must_fix": [" "], "to_verify": ["EUR 1,074 price"]}')["verdict"] == "ok"


def test_check_one_hides_the_draft_under_check_from_the_context(monkeypatch):
    seen = {}
    def post(url, body):
        assert url.endswith("/chat/tools/relay_email") and body == {"args": {"item_id": "i1"}}
        return 200, {"text": '{"thread": [], "drafts": [{"id": "d1", "body": "OLD TEXT"}, {"id": "d2", "body": "linked"}]}'}
    def ask(prompt, model):
        seen["prompt"], seen["model"] = prompt, model
        return '{"must_fix": [], "to_verify": []}'
    monkeypatch.setattr(rc.relay_model, "ask", ask)
    out = rc.check_one({"id": "d1", "item_id": "i1", "to_emails": ["a@b.c"], "subject": "Re: packs", "body_text": "NEW TEXT"}, post, "2026-12-05")
    assert out["verdict"] == "ok" and seen["model"] == rc.CHECKER_MODEL
    assert "OLD TEXT" not in seen["prompt"] and "NEW TEXT" in seen["prompt"] and "linked" in seen["prompt"]


class FakeCursor:
    def __init__(self, rows):
        self.rows, self.writes, self._last = rows, [], None
    def execute(self, sql, params):
        if sql.lstrip().startswith("update"):
            self.writes.append(params)
        else:
            self._last = self.rows.get(params[0])
    def fetchone(self):
        return self._last


def test_fix_pass_fixes_once_and_checks_the_new_version(monkeypatch):
    calls = []
    def post(url, body, timeout=None):
        calls.append((url.rsplit("/", 1)[-1], body, timeout))
        if url.endswith("/fixup"):
            return 200, {"outcome": "fixed" if body["draft_id"] == "d1" else "skipped", "why": None if body["draft_id"] == "d1" else "Alex edited this draft himself."}
        return 200, {"text": '{"thread": [], "drafts": []}'}
    monkeypatch.setattr(rc.relay_model, "ask", lambda prompt, model: '{"must_fix": [], "to_verify": ["EUR 3,500"]}')
    cur = FakeCursor({"d1": {"id": "d1", "item_id": "i1", "version": "v2", "body_text": "Fixed", "to_emails": [], "subject": ""}})
    flagged = [{"id": "d1", "item_id": "i1", "version": "v1", "checks": {"must_fix": ["Quotes a price to a supplier"]}},
               {"id": "d2", "item_id": "i2", "version": "v1", "checks": {"must_fix": ["Past date"]}}]
    out = rc.fix_and_recheck(cur, flagged, post, "2026-12-05")
    fixups = [c for c in calls if c[0] == "fixup"]
    assert len(fixups) == 2 and all(c[2] == 600 for c in fixups)  # one turn each, with a long wait
    assert out[0]["outcome"] == "fixed" and out[0]["after"]["verdict"] == "ok"
    assert out[1]["outcome"] == "skipped" and "after" not in out[1]
    (saved, version, draft_id), = cur.writes  # only the fixed draft is re-checked and saved, against its new version
    assert draft_id == "d1" and version == "v2" and '"fixed": ["Quotes a price to a supplier"]' in saved
