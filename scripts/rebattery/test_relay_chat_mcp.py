import json

import relay_chat_mcp as rc
import relay_desk_mcp as rd


def server(answer=(200, {"text": "ok"})):
    calls = []
    def post(url, body):
        calls.append((url, body))
        return answer
    return rc.ChatServer(post, crm_url="http://crm"), calls


def test_lists_the_chat_tools_the_shared_look_ups_and_the_actions():
    s, _ = server()
    names = [t["name"] for t in s.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"]]
    assert names[:5] == ["relay_inbox", "relay_email", "relay_person", "relay_wants", "relay_want"]
    assert set(names[5:]) == set(rc.SHARED) | rc.ACT_NAMES | {"relay_files", "relay_voice", "relay_sent"}
    assert not {"relay_write_reply", "relay_update_draft"} & set(names)  # the desk's own writing tools stay the desk's
    assert {"relay_write", "relay_add_email"} <= rc.ACT_NAMES  # the chat writes through its own act endpoint, with the same checks


def test_reading_tools_are_read_only_and_only_the_sending_tools_are_marked_as_sending():
    reading = [t for t in rc.TOOLS if t["name"] not in rc.ACT_NAMES]
    assert all(t["annotations"]["readOnlyHint"] for t in reading)
    sending = {t["name"] for t in rc.ACT_TOOLS if t["annotations"].get("destructiveHint")}
    assert sending == {"relay_send", "relay_schedule", "relay_stop"}


def test_actions_go_to_the_act_endpoint():
    s, calls = server()
    s.handle({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "relay_send", "arguments": {"dry_run": True}}})
    assert calls == [("http://crm/api/relay/internal/chat/act/relay_send", {"args": {"dry_run": True}})]


def test_calls_go_to_the_chat_endpoint_with_args_only():
    s, calls = server()
    out = s.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "relay_inbox", "arguments": {"limit": 5}}})
    assert out["result"] == {"content": [{"type": "text", "text": "ok"}], "isError": False}
    assert calls == [("http://crm/api/relay/internal/chat/tools/relay_inbox", {"args": {"limit": 5}})]


def test_refuses_desk_write_tools_and_reports_crm_errors():
    s, calls = server((400, {"error": "item_id is required"}))
    refused = s.call_tool("relay_write_reply", {"body": "x"})
    assert refused["isError"] and not calls
    failed = s.call_tool("relay_email", {})
    assert failed == {"content": [{"type": "text", "text": "item_id is required"}], "isError": True}


def test_the_desk_server_keeps_its_own_tools():
    s = rd.Server("item", "run", False, lambda u, b: (200, {"text": "ok"}), crm_url="http://crm")
    names = [t["name"] for t in s.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"]]
    assert "relay_write_reply" in names and "relay_inbox" not in names
    assert json.dumps(s.call_tool("relay_inbox", {})).count("Unknown tool") == 1


def test_writing_a_reply_needs_the_read_token_from_relay_email():
    by_name = {t["name"]: t for t in rc.TOOLS}
    for name in ("relay_write", "relay_add_email"):
        assert "read_token" in by_name[name]["inputSchema"]["required"]
        assert "relay_email" in by_name[name]["description"]
    assert "read_token" in by_name["relay_email"]["description"]
