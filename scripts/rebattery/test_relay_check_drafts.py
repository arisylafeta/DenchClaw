import json
import relay_check_drafts as rc


def test_parse_keeps_four_short_lists_and_sets_the_verdict():
    out = rc.parse('Here you go: {"must_fix": ["Ignores the VAT question"], "to_verify": []}')
    assert out == {"must_fix": ["Ignores the VAT question"], "to_verify": [], "needs_you": [], "verdict": "check"}
    assert rc.parse('{"must_fix": [" "], "to_verify": ["EUR 1,074 price"]}')["verdict"] == "ok"


def test_parse_sorts_notes_into_wrong_needs_you_and_check():
    # This morning's real notes: a gap, a self-cleared note, a guess, and a real one.
    answer = json.dumps({"must_fix": [
        "[BLANK: Alex's WhatsApp number] placeholder left in; the number must be filled in before sending.",
        "Draft says 'customer keen', hinting at buyer demand; fine, but no buyer details leaked. No issue.",
        "Asks for photos and nameplate details, which Elena may already have supplied (has_files true)",
        "Asks which site to return to, but Rick said he doesn't want the pack back.",
    ], "to_verify": []})
    body = "Hi Rick,\n\n[BLANK: Alex's WhatsApp number] and [BLANK: price for i4 pack (ref s1)]."
    out = rc.parse(answer, body)
    assert out["must_fix"] == ["Asks which site to return to, but Rick said he doesn't want the pack back."]
    assert out["to_verify"] == ["Asks for photos and nameplate details, which Elena may already have supplied (has_files true)"]
    assert out["needs_you"] == ["Alex's WhatsApp number"]  # the price gap is Relay's to fill
    assert out["verdict"] == "check"


def test_a_call_time_gap_is_wrong_and_gets_the_fix_up():
    body = "Hi Fabio,\n\n[BLANK: does Monday 7 Dec, 15:05 to 15:30 CET (14:05 UK) work for you, or an alternative time]"
    out = rc.parse('{"must_fix": [], "to_verify": []}', body)
    assert out["must_fix"] == [rc.CALL_FIX] and out["needs_you"] == [] and out["verdict"] == "check"
    assert rc.gaps("[BLANK: lead time for the 12 packs] [BLANK: offer figure]") == (["lead time for the 12 packs", "offer figure"], [])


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


def test_fix_pass_runs_once_per_email_and_checks_what_changed(monkeypatch):
    calls = []
    def post(url, body, timeout=None):
        calls.append((url.rsplit("/", 1)[-1], body, timeout))
        if url.endswith("/fixup"):
            return 200, {"outcome": "fixed"}
        return 200, {"text": '{"thread": [], "drafts": []}'}
    monkeypatch.setattr(rc.relay_model, "ask", lambda prompt, model: '{"must_fix": [], "to_verify": ["EUR 3,500"]}')
    cur = FakeCursor({"d1": {"id": "d1", "item_id": "i1", "role": "primary", "version": "v2", "body_text": "Fixed", "to_emails": [], "subject": ""},
                      "d2": {"id": "d2", "item_id": "i1", "role": "follow", "version": "v1", "body_text": "Same", "to_emails": ["s@x.lt"], "subject": ""}})
    flagged = [{"id": "d2", "item_id": "i1", "role": "follow", "version": "v1", "to_emails": ["s@x.lt"], "checks": {"must_fix": ["Names the buyer"]}},
               {"id": "d1", "item_id": "i1", "role": "primary", "version": "v1", "checks": {"must_fix": ["Quotes a price to a supplier"]}},
               {"id": "d3", "item_id": "i3", "role": "primary", "version": "v1", "alex_edited": True, "checks": {"must_fix": ["Past date"]}}]
    out = rc.fix_and_recheck(cur, flagged, post, "2026-12-05")
    fixups = [c for c in calls if c[0] == "fixup"]
    assert len(fixups) == 1 and fixups[0][2] == 600  # one turn for the email, none for the draft Alex edited
    assert fixups[0][1]["draft_id"] == "d1" and fixups[0][1]["must_fix"] == [
        "In the email to s@x.lt: Names the buyer", "In the reply: Quotes a price to a supplier"]
    assert out[0]["outcome"] == "fixed" and list(out[0]["after"]) == ["d1"]  # d2 didn't change, so it isn't re-read
    (saved, version, draft_id), = cur.writes
    assert draft_id == "d1" and version == "v2" and '"fixed": ["Quotes a price to a supplier"]' in saved


def test_when_the_writer_keeps_a_draft_its_reasons_replace_the_wrong_notes(monkeypatch):
    def post(url, body, timeout=None):
        return 200, {"outcome": "unchanged", "said": "The Annullato email cancelled an older invite; Monday's call is live in the calendar."}
    cur = FakeCursor({"d1": {"id": "d1", "item_id": "i1", "role": "primary", "version": "v1", "body_text": "Hi", "to_emails": [], "subject": ""}})
    flagged = [{"id": "d1", "item_id": "i1", "role": "primary", "version": "v1", "checks": {"must_fix": ["Accepts a cancelled invite"], "to_verify": []}}]
    out = rc.fix_and_recheck(cur, flagged, post, "2026-12-06")
    kept = out[0]["after"]["d1"]
    assert kept["must_fix"] == [] and kept["disputed"] == ["Accepts a cancelled invite"] and kept["verdict"] == "ok"
    assert kept["to_verify"][0].startswith("Relay's writer checked and kept it: The Annullato email")
    (_, version, draft_id), = cur.writes
    assert (draft_id, version) == ("d1", "v1")
