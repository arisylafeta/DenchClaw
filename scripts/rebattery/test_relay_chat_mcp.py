import json

import relay_chat_mcp as rc
import relay_desk_mcp as rd


def server(answer=(200, {"text": "ok"})):
    calls = []
    def post(url, body):
        calls.append((url, body))
        return answer
    return rc.ChatServer(post, crm_url="http://crm"), calls


def test_lists_the_chat_tools_and_the_shared_look_ups_only():
    s, _ = server()
    names = [t["name"] for t in s.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"]]
    assert names[:3] == ["relay_inbox", "relay_email", "relay_person"]
    assert set(names[3:]) == set(rc.SHARED)
    assert not {"relay_write_reply", "relay_update_draft", "relay_add_email"} & set(names)  # nothing that writes


def test_every_chat_tool_is_read_only():
    assert all(t.get("annotations", {}).get("readOnlyHint") for t in rc.TOOLS)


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
