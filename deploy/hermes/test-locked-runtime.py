"""Smoke the pinned Hermes gateway inside the isolated FL07 Docker lab."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
import uuid


class SyntheticProvider(BaseHTTPRequestHandler):
    effects = 0

    def reply(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/effects":
            self.reply({"inference": type(self).effects})
        elif self.path == "/v1/models":
            self.reply({"object": "list", "data": [{"id": "vaarg-synthetic", "object": "model"}]})
        else:
            self.reply({"error": "Unknown synthetic route"}, status=404)

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.reply({"error": "Unknown synthetic route"}, status=404)
            return
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        type(self).effects += 1
        self.reply({
            "id": "synthetic-completion",
            "object": "chat.completion",
            "created": 0,
            "model": "vaarg-synthetic",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "Synthetic"},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        })


def synthetic_effects():
    with urllib.request.urlopen("http://synthetic:8999/effects", timeout=3) as response:
        return json.load(response)["inference"]


def gateway(path, *, payload=None, authenticated=True):
    headers = {}
    if authenticated:
        headers["Authorization"] = f"Bearer {os.environ['API_SERVER_KEY']}"
    if payload is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        f"http://127.0.0.1:8642{path}",
        data=json.dumps(payload).encode() if payload is not None else None,
        headers=headers,
    )
    with urllib.request.urlopen(request, timeout=8) as response:
        return json.load(response)


def main():
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "DEEPSEEK_API_KEY"):
        if os.environ.get(name):
            raise AssertionError(f"Provider credential present in Hermes: {name}")
    gateway("/health", authenticated=False)
    assert synthetic_effects() == 0
    try:
        socket.create_connection((os.environ["LAB_OUTSIDE_IP"], 8999), timeout=2).close()
    except OSError:
        print("Direct connection to the synthetic upstream on a separate network was denied.")
    else:
        raise AssertionError("Hermes can reach the direct synthetic upstream")

    payload = {"input": "Synthetic smoke probe", "session_id": f"fl07-{uuid.uuid4()}"}
    try:
        gateway("/v1/runs", payload=payload, authenticated=False)
    except urllib.error.HTTPError as error:
        assert error.code in (401, 403)
    else:
        raise AssertionError("The gateway accepted a run without its API key")

    run = gateway("/v1/runs", payload=payload)
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        record = gateway(f"/v1/runs/{run['run_id']}")
        if "UNSAFE_RUNTIME_CONFINEMENT" in json.dumps(record):
            break
        if record.get("status") in {"completed", "failed", "cancelled", "succeeded"}:
            raise AssertionError(f"Run ended without the confinement veto: {record.get('status')}")
        time.sleep(1)
    else:
        raise AssertionError("Timed out waiting for the confined Hermes turn")

    from model_tools import handle_function_call
    from hermes_cli.plugins import _dispatch_pre_tool_call_hooks

    session_id = payload["session_id"]
    result = handle_function_call("terminal", {"command": "false"}, session_id=session_id)
    assert "FORBIDDEN_RUNTIME_TOOL" in result, "Expected the plugin to block terminal"
    # Hermes reserves delegate_task for the agent loop, which invokes this guard.
    block, _ = _dispatch_pre_tool_call_hooks(
        "delegate_task", {"tasks": [{"goal": "Synthetic smoke probe"}]}, session_id=session_id,
    )
    assert block and "FORBIDDEN_RUNTIME_TOOL" in block, "Expected the agent-loop guard to block delegation"
    assert synthetic_effects() == 0, "An inference request reached the synthetic provider"
    print("Pinned Hermes rejected an unauthenticated run and blocked inference, terminal and delegation.")


if __name__ == "__main__":
    if sys.argv[1:] == ["synthetic-provider"]:
        HTTPServer(("0.0.0.0", 8999), SyntheticProvider).serve_forever()
    else:
        main()
