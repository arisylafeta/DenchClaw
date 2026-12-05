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
