"""SSE framing and provider stream parsing for ASK (no network)."""
from __future__ import annotations

import json

from showme.assistant.streaming import parse_anthropic_line, parse_openai_line, sse_frame, word_chunks


def test_sse_frame_has_event_and_single_line_json_data():
    frame = sse_frame("delta", {"text": "line one\nline two", "n": 2})
    lines = frame.split("\n")
    assert lines[0] == "event: delta"
    assert lines[1].startswith("data: ")
    assert json.loads(lines[1][len("data: "):]) == {"text": "line one\nline two", "n": 2}
    assert frame.endswith("\n\n")


def test_anthropic_text_delta_is_yielded():
    line = 'data: ' + json.dumps({"type": "content_block_delta", "index": 0,
                                   "delta": {"type": "text_delta", "text": "AAPL"}})
    assert parse_anthropic_line(line) == ("delta", "AAPL")


def test_anthropic_usage_events_are_parsed():
    start = 'data: ' + json.dumps({"type": "message_start",
                                   "message": {"usage": {"input_tokens": 321}}})
    end = 'data: ' + json.dumps({"type": "message_delta", "usage": {"output_tokens": 77}})
    assert parse_anthropic_line(start) == ("usage", {"input_tokens": 321, "output_tokens": 0})
    assert parse_anthropic_line(end) == ("usage", {"input_tokens": 0, "output_tokens": 77})


def test_anthropic_error_event_surfaces_message():
    line = 'data: ' + json.dumps({"type": "error", "error": {"message": "overloaded"}})
    assert parse_anthropic_line(line) == ("error", "overloaded")


def test_anthropic_non_text_lines_are_ignored():
    assert parse_anthropic_line("event: ping") is None
    assert parse_anthropic_line("") is None
    assert parse_anthropic_line("data: [DONE]") is None
    assert parse_anthropic_line("data: {not json") is None
    ping = 'data: ' + json.dumps({"type": "ping"})
    assert parse_anthropic_line(ping) is None


def test_openai_delta_and_usage_are_parsed():
    delta = 'data: ' + json.dumps({"choices": [{"delta": {"content": "Hi"}}]})
    usage = 'data: ' + json.dumps({"choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 4}})
    assert parse_openai_line(delta) == ("delta", "Hi")
    assert parse_openai_line(usage) == ("usage", {"input_tokens": 9, "output_tokens": 4})
    assert parse_openai_line("data: [DONE]") is None


def test_word_chunks_reassemble_the_original_text():
    text = "AAPL closed at 190 [1]. Volume was steady across the session today."
    pieces = list(word_chunks(text, size=3))
    assert len(pieces) > 1
    assert "".join(pieces).strip() == text
