//! Single-pass zero-copy SSE frame parser, Google->Anthropic streaming chunk
//! translator (typed serde + RawValue, zero serde_json::Value allocations),
//! and fast linear-time token estimator.

use std::borrow::Cow;
use std::fmt::Write as _;

use serde::Deserialize;
use serde_json::value::RawValue;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BlockType {
    None,
    Thinking,
    Text,
    ToolUse,
}

#[derive(Deserialize)]
struct UsageMetadata {
    #[serde(rename = "promptTokenCount")]
    prompt_token_count: Option<i64>,
    #[serde(rename = "candidatesTokenCount")]
    candidates_token_count: Option<i64>,
    #[serde(rename = "cachedContentTokenCount")]
    cached_content_token_count: Option<i64>,
}

#[derive(Deserialize)]
struct FunctionCall<'a> {
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    args: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Part<'a> {
    thought: Option<bool>,
    #[serde(borrow)]
    text: Option<Cow<'a, str>>,
    #[serde(rename = "thoughtSignature", borrow)]
    thought_signature: Option<Cow<'a, str>>,
    #[serde(rename = "functionCall", borrow)]
    function_call: Option<FunctionCall<'a>>,
}

#[derive(Deserialize)]
struct Content<'a> {
    #[serde(borrow)]
    parts: Option<Vec<Part<'a>>>,
}

#[derive(Deserialize)]
struct Candidate<'a> {
    #[serde(borrow)]
    content: Option<Content<'a>>,
    #[serde(rename = "finishReason", borrow)]
    finish_reason: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct InnerResponse<'a> {
    #[serde(borrow)]
    candidates: Option<Vec<Candidate<'a>>>,
    #[serde(rename = "usageMetadata")]
    usage_metadata: Option<UsageMetadata>,
}

#[derive(Deserialize)]
struct WireFrame<'a> {
    #[serde(borrow)]
    response: Option<InnerResponse<'a>>,
    #[serde(borrow)]
    candidates: Option<Vec<Candidate<'a>>>,
    #[serde(rename = "usageMetadata")]
    usage_metadata: Option<UsageMetadata>,
}

/// Write a JSON-quoted string directly into `out` with zero intermediate allocations.
#[inline]
fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    let bytes = s.as_bytes();
    let mut last = 0;
    for (i, &b) in bytes.iter().enumerate() {
        let esc = match b {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            0x08 => "\\b",
            0x0C => "\\f",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0x00..=0x1F => {
                if i > last {
                    out.push_str(&s[last..i]);
                }
                let _ = write!(out, "\\u{:04x}", b);
                last = i + 1;
                continue;
            }
            _ => continue,
        };
        if i > last {
            out.push_str(&s[last..i]);
        }
        out.push_str(esc);
        last = i + 1;
    }
    if last < bytes.len() {
        out.push_str(&s[last..]);
    }
    out.push('"');
}

/// Compact raw JSON string without unnecessary whitespace (matching JSON.stringify).
fn compact_raw_json(raw: &str) -> Cow<'_, str> {
    if !raw.bytes().any(|b| b == b' ' || b == b'\n' || b == b'\r' || b == b'\t') {
        return Cow::Borrowed(raw);
    }
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut in_str = false;
    let mut escaped = false;
    for (i, &b) in bytes.iter().enumerate() {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            out.push(raw.as_bytes()[i] as char);
        } else {
            if b == b'"' {
                in_str = true;
                out.push('"');
            } else if !b.is_ascii_whitespace() {
                out.push(b as char);
            }
        }
    }
    // Fallback to serde_json if non-ASCII bytes were present inside strings
    if !raw.is_ascii() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) {
            if let Ok(s) = serde_json::to_string(&v) {
                return Cow::Owned(s);
            }
        }
    }
    Cow::Owned(out)
}

/// Stateful single-pass SSE translator matching `src/cloudcode-client.js` `streamSSEResponse`.
pub struct GoogleSseTranslator {
    message_id: String,
    model: String,
    min_sig_len: usize,
    has_emitted_start: bool,
    block_index: usize,
    current_block_type: BlockType,
    current_thinking_sig: String,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    stop_reason: &'static str,
    remainder: String,
    tool_counter: u64,
}

pub struct TranslatedChunk {
    pub events_json: String,
    pub wire_sse: String,
    pub signatures: Vec<(String, String)>,
}

struct EventSink {
    emit_events: bool,
    emit_wire: bool,
    events_json: String,
    event_count: usize,
    wire_sse: String,
    scratch: String,
}

impl EventSink {
    fn new(emit_events: bool, emit_wire: bool, hint_bytes: usize) -> Self {
        let mut events_json = if emit_events {
            String::with_capacity(hint_bytes + 16)
        } else {
            String::new()
        };
        if emit_events {
            events_json.push('[');
        }
        let wire_sse = if emit_wire {
            String::with_capacity(hint_bytes + 64)
        } else {
            String::new()
        };
        Self {
            emit_events,
            emit_wire,
            events_json,
            event_count: 0,
            wire_sse,
            scratch: String::with_capacity(256),
        }
    }

    #[inline]
    fn emit_from_scratch(&mut self, ev_type: &str) {
        if self.emit_events {
            if self.event_count > 0 {
                self.events_json.push(',');
            }
            self.events_json.push_str(&self.scratch);
        }
        if self.emit_wire {
            self.wire_sse.push_str("event: ");
            self.wire_sse.push_str(ev_type);
            self.wire_sse.push_str("\ndata: ");
            self.wire_sse.push_str(&self.scratch);
            self.wire_sse.push_str("\n\n");
        }
        self.event_count += 1;
    }

    fn finish(mut self) -> (String, String) {
        if self.emit_events {
            self.events_json.push(']');
        }
        (self.events_json, self.wire_sse)
    }
}

impl GoogleSseTranslator {
    pub fn new(message_id: String, model: String, min_sig_len: usize) -> Self {
        Self {
            message_id,
            model,
            min_sig_len,
            has_emitted_start: false,
            block_index: 0,
            current_block_type: BlockType::None,
            current_thinking_sig: String::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            stop_reason: "end_turn",
            remainder: String::new(),
            tool_counter: 0,
        }
    }

    fn next_tool_id(&mut self) -> String {
        self.tool_counter += 1;
        let prefix: String = self.message_id.chars().take(12).collect();
        format!("toolu_{prefix}_{:08x}", self.tool_counter)
    }

    fn emit_message_start(&self, sink: &mut EventSink) {
        sink.scratch.clear();
        sink.scratch.push_str("{\"type\":\"message_start\",\"message\":{\"id\":");
        push_json_str(&mut sink.scratch, &self.message_id);
        sink.scratch.push_str(",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"model\":");
        push_json_str(&mut sink.scratch, &self.model);
        let _ = write!(
            sink.scratch,
            ",\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{{\"input_tokens\":{},\"output_tokens\":0,\"cache_read_input_tokens\":{},\"cache_creation_input_tokens\":0}}}}}}",
            self.input_tokens - self.cache_read_tokens,
            self.cache_read_tokens
        );
        sink.emit_from_scratch("message_start");
    }

    fn emit_block_stop(&self, sink: &mut EventSink) {
        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_stop\",\"index\":{}}}",
            self.block_index
        );
        sink.emit_from_scratch("content_block_stop");
    }

    fn emit_signature_delta(&self, sink: &mut EventSink, sig: &str) {
        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_delta\",\"index\":{},\"delta\":{{\"type\":\"signature_delta\",\"signature\":",
            self.block_index
        );
        push_json_str(&mut sink.scratch, sig);
        sink.scratch.push_str("}}");
        sink.emit_from_scratch("content_block_delta");
    }

    fn emit_thinking_start(&self, sink: &mut EventSink) {
        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_start\",\"index\":{},\"content_block\":{{\"type\":\"thinking\",\"thinking\":\"\"}}}}",
            self.block_index
        );
        sink.emit_from_scratch("content_block_start");
    }

    fn emit_thinking_delta(&self, sink: &mut EventSink, text: &str) {
        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_delta\",\"index\":{},\"delta\":{{\"type\":\"thinking_delta\",\"thinking\":",
            self.block_index
        );
        push_json_str(&mut sink.scratch, text);
        sink.scratch.push_str("}}");
        sink.emit_from_scratch("content_block_delta");
    }

    fn emit_text_start(&self, sink: &mut EventSink) {
        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_start\",\"index\":{},\"content_block\":{{\"type\":\"text\",\"text\":\"\"}}}}",
            self.block_index
        );
        sink.emit_from_scratch("content_block_start");
    }

    fn emit_text_delta(&self, sink: &mut EventSink, text: &str) {
        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_delta\",\"index\":{},\"delta\":{{\"type\":\"text_delta\",\"text\":",
            self.block_index
        );
        push_json_str(&mut sink.scratch, text);
        sink.scratch.push_str("}}");
        sink.emit_from_scratch("content_block_delta");
    }

    fn emit_tool_use(&self, sink: &mut EventSink, tool_id: &str, name: Option<&str>, sig: Option<&str>, args_json: &str) {
        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_start\",\"index\":{},\"content_block\":{{\"type\":\"tool_use\",\"id\":",
            self.block_index
        );
        push_json_str(&mut sink.scratch, tool_id);
        sink.scratch.push_str(",\"name\":");
        if let Some(n) = name {
            push_json_str(&mut sink.scratch, n);
        } else {
            sink.scratch.push_str("null");
        }
        sink.scratch.push_str(",\"input\":{}");
        if let Some(s) = sig {
            sink.scratch.push_str(",\"thoughtSignature\":");
            push_json_str(&mut sink.scratch, s);
        }
        sink.scratch.push_str("}}");
        sink.emit_from_scratch("content_block_start");

        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"content_block_delta\",\"index\":{},\"delta\":{{\"type\":\"input_json_delta\",\"partial_json\":",
            self.block_index
        );
        push_json_str(&mut sink.scratch, args_json);
        sink.scratch.push_str("}}");
        sink.emit_from_scratch("content_block_delta");
    }

    pub fn push_chunk(&mut self, chunk: &str, flush: bool, emit_wire: bool) -> TranslatedChunk {
        self.push_chunk_mode(chunk, flush, true, emit_wire)
    }

    pub fn push_chunk_wire_only(&mut self, chunk: &str, flush: bool) -> TranslatedChunk {
        self.push_chunk_mode(chunk, flush, false, true)
    }

    fn push_chunk_mode(
        &mut self,
        chunk: &str,
        flush: bool,
        emit_events: bool,
        emit_wire: bool,
    ) -> TranslatedChunk {
        let hint = chunk.len() + self.remainder.len();
        let mut sink = EventSink::new(emit_events, emit_wire, hint);
        let mut signatures: Vec<(String, String)> = Vec::new();

        // Fast path: if no prior remainder, scan `chunk` directly without copying it!
        if self.remainder.is_empty() {
            let bytes = chunk.as_bytes();
            let n = bytes.len();
            let mut start = 0;
            for (i, &ch) in bytes.iter().enumerate() {
                if ch == b'\n' {
                    self.process_line(&chunk[start..i], &mut sink, &mut signatures);
                    start = i + 1;
                }
            }
            if flush {
                if start < n {
                    self.process_line(&chunk[start..n], &mut sink, &mut signatures);
                }
            } else if start < n {
                self.remainder.push_str(&chunk[start..n]);
            }
        } else {
            self.remainder.push_str(chunk);
            let buf = std::mem::take(&mut self.remainder);
            let bytes = buf.as_bytes();
            let n = bytes.len();
            let mut start = 0;
            for (i, &ch) in bytes.iter().enumerate() {
                if ch == b'\n' {
                    self.process_line(&buf[start..i], &mut sink, &mut signatures);
                    start = i + 1;
                }
            }
            if flush {
                if start < n {
                    self.process_line(&buf[start..n], &mut sink, &mut signatures);
                }
            } else if start < n {
                self.remainder.push_str(&buf[start..n]);
            }
        }

        let (events_json, wire_sse) = sink.finish();
        TranslatedChunk {
            events_json,
            wire_sse,
            signatures,
        }
    }

    pub fn finish(&mut self, emit_wire: bool) -> TranslatedChunk {
        self.finish_mode(true, emit_wire)
    }

    pub fn finish_wire_only(&mut self) -> TranslatedChunk {
        self.finish_mode(false, true)
    }

    fn finish_mode(&mut self, emit_events: bool, emit_wire: bool) -> TranslatedChunk {
        let mut sink = EventSink::new(emit_events, emit_wire, 512);

        if !self.has_emitted_start {
            self.has_emitted_start = true;
            self.emit_message_start(&mut sink);
            self.emit_text_start(&mut sink);
            self.emit_text_delta(&mut sink, "");
            self.current_block_type = BlockType::Text;
        }

        if self.current_block_type != BlockType::None {
            if self.current_block_type == BlockType::Thinking && !self.current_thinking_sig.is_empty() {
                let sig = std::mem::take(&mut self.current_thinking_sig);
                self.emit_signature_delta(&mut sink, &sig);
            }
            self.emit_block_stop(&mut sink);
            self.current_block_type = BlockType::None;
        }

        sink.scratch.clear();
        let _ = write!(
            sink.scratch,
            "{{\"type\":\"message_delta\",\"delta\":{{\"stop_reason\":\"{}\",\"stop_sequence\":null}},\"usage\":{{\"output_tokens\":{},\"cache_read_input_tokens\":{},\"cache_creation_input_tokens\":0}}}}",
            self.stop_reason, self.output_tokens, self.cache_read_tokens
        );
        sink.emit_from_scratch("message_delta");

        sink.scratch.clear();
        sink.scratch.push_str("{\"type\":\"message_stop\"}");
        sink.emit_from_scratch("message_stop");

        let (events_json, wire_sse) = sink.finish();
        TranslatedChunk {
            events_json,
            wire_sse,
            signatures: Vec::new(),
        }
    }

    fn process_line(
        &mut self,
        line: &str,
        sink: &mut EventSink,
        signatures: &mut Vec<(String, String)>,
    ) {
        let Some(rest) = line.strip_prefix("data:") else {
            return;
        };
        let json_text = rest.trim();
        if json_text.is_empty() {
            return;
        }
        let Ok(frame) = serde_json::from_str::<WireFrame<'_>>(json_text) else {
            return;
        };

        let (candidates, usage_meta) = if let Some(resp) = frame.response {
            (resp.candidates, resp.usage_metadata)
        } else {
            (frame.candidates, frame.usage_metadata)
        };

        if let Some(usage) = usage_meta {
            if let Some(v) = usage.prompt_token_count {
                if v != 0 {
                    self.input_tokens = v;
                }
            }
            if let Some(v) = usage.candidates_token_count {
                if v != 0 {
                    self.output_tokens = v;
                }
            }
            if let Some(v) = usage.cached_content_token_count {
                if v != 0 {
                    self.cache_read_tokens = v;
                }
            }
        }

        let first_candidate = candidates.as_ref().and_then(|c| c.first());
        let parts = first_candidate
            .and_then(|c| c.content.as_ref())
            .and_then(|c| c.parts.as_ref());

        if let Some(parts_arr) = parts {
            if !self.has_emitted_start && !parts_arr.is_empty() {
                self.has_emitted_start = true;
                self.emit_message_start(sink);
            }

            for part in parts_arr {
                if part.thought == Some(true) {
                    let text = part.text.as_deref().unwrap_or("");
                    let sig = part.thought_signature.as_deref().unwrap_or("");

                    if self.current_block_type != BlockType::Thinking {
                        if self.current_block_type != BlockType::None {
                            self.emit_block_stop(sink);
                            self.block_index += 1;
                        }
                        self.current_block_type = BlockType::Thinking;
                        self.current_thinking_sig.clear();
                        self.emit_thinking_start(sink);
                    }

                    if sig.len() >= self.min_sig_len {
                        self.current_thinking_sig.clear();
                        self.current_thinking_sig.push_str(sig);
                    }

                    self.emit_thinking_delta(sink, text);
                } else if let Some(text) = part.text.as_deref() {
                    if text.is_empty()
                        || (self.current_block_type != BlockType::Text && text.trim().is_empty())
                    {
                        continue;
                    }
                    if self.current_block_type != BlockType::Text {
                        if self.current_block_type == BlockType::Thinking
                            && !self.current_thinking_sig.is_empty()
                        {
                            let sig = std::mem::take(&mut self.current_thinking_sig);
                            self.emit_signature_delta(sink, &sig);
                        }
                        if self.current_block_type != BlockType::None {
                            self.emit_block_stop(sink);
                            self.block_index += 1;
                        }
                        self.current_block_type = BlockType::Text;
                        self.emit_text_start(sink);
                    }
                    self.emit_text_delta(sink, text);
                } else if let Some(fc) = part.function_call.as_ref() {
                    let fc_sig = part.thought_signature.as_deref().unwrap_or("");
                    if self.current_block_type == BlockType::Thinking
                        && !self.current_thinking_sig.is_empty()
                    {
                        let sig = std::mem::take(&mut self.current_thinking_sig);
                        self.emit_signature_delta(sink, &sig);
                    }
                    if self.current_block_type != BlockType::None {
                        self.emit_block_stop(sink);
                        self.block_index += 1;
                    }
                    self.current_block_type = BlockType::ToolUse;
                    self.stop_reason = "tool_use";

                    let tool_id = fc
                        .id
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| self.next_tool_id());

                    let sig_opt = if fc_sig.len() >= self.min_sig_len {
                        signatures.push((tool_id.clone(), fc_sig.to_owned()));
                        Some(fc_sig)
                    } else {
                        None
                    };

                    let args_str = fc
                        .args
                        .map(|raw| compact_raw_json(raw.get()))
                        .unwrap_or(Cow::Borrowed("{}"));

                    self.emit_tool_use(sink, &tool_id, fc.name.as_deref(), sig_opt, &args_str);
                }
            }
        }

        if let Some(reason) = first_candidate.and_then(|c| c.finish_reason.as_deref()) {
            if reason == "MAX_TOKENS" {
                self.stop_reason = "max_tokens";
            } else if reason == "STOP" && self.stop_reason != "tool_use" {
                self.stop_reason = "end_turn";
            }
        }
    }
}

/// Fast single-pass SSE `data:` frame extractor.
pub fn extract_sse_data_frames(chunk: &str, remainder: &str, flush: bool) -> (Vec<String>, String) {
    let mut frames = Vec::new();
    let combined;
    let buf: &str = if remainder.is_empty() {
        chunk
    } else {
        combined = format!("{remainder}{chunk}");
        &combined
    };

    let bytes = buf.as_bytes();
    let n = bytes.len();
    let mut start = 0;

    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            let line = &buf[start..i];
            if let Some(rest) = line.strip_prefix("data:") {
                let trimmed = rest.trim();
                if !trimmed.is_empty() {
                    frames.push(trimmed.to_owned());
                }
            }
            start = i + 1;
        }
    }

    if flush {
        if start < n {
            let line = &buf[start..n];
            if let Some(rest) = line.strip_prefix("data:") {
                let trimmed = rest.trim();
                if !trimmed.is_empty() {
                    frames.push(trimmed.to_owned());
                }
            }
        }
        (frames, String::new())
    } else {
        (frames, buf[start..].to_owned())
    }
}

/// Fast single-pass BPE-style token estimator with exact parity to JS fallback.
pub fn count_tokens(text: &str) -> u32 {
    if text.is_empty() {
        return 0;
    }
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mut tokens: u32 = 0;
    let mut i = 0;

    while i < n {
        let b = bytes[i];
        if b < 0x80 {
            if b.is_ascii_alphabetic() || b == b'_' {
                let start = i;
                i += 1;
                while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                let len = (i - start) as u32;
                tokens += len.div_ceil(4);
            } else if b.is_ascii_digit() {
                let start = i;
                i += 1;
                while i < n && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                let len = (i - start) as u32;
                tokens += len.div_ceil(3);
            } else if b == b'\n' {
                tokens += 1;
                i += 1;
            } else if b.is_ascii_whitespace() {
                while i < n && bytes[i].is_ascii_whitespace() && bytes[i] != b'\n' {
                    i += 1;
                }
            } else {
                tokens += 1;
                i += 1;
            }
        } else {
            let ch_len = if b & 0xE0 == 0xC0 {
                2
            } else if b & 0xF0 == 0xE0 {
                3
            } else if b & 0xF8 == 0xF0 {
                4
            } else {
                1
            };
            tokens += if ch_len >= 3 { 2 } else { 1 };
            i = (i + ch_len).min(n);
        }
    }
    tokens
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn test_sse_translator_roundtrip() {
        let mut tr = GoogleSseTranslator::new("msg_test123".to_owned(), "gemini-3-flash".to_owned(), 50);
        let chunk = concat!(
            "data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello \"}]}}],\"usageMetadata\":{\"promptTokenCount\":12,\"cachedContentTokenCount\":2,\"candidatesTokenCount\":3}}}\n",
            "data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"world!\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"candidatesTokenCount\":5}}}\n"
        );
        let r1 = tr.push_chunk(chunk, true, true);
        let evs1: Vec<Value> = serde_json::from_str(&r1.events_json).unwrap();
        assert_eq!(evs1[0]["type"], "message_start");
        assert_eq!(evs1[0]["message"]["usage"]["input_tokens"], 10);
        assert_eq!(evs1[1]["type"], "content_block_start");
        assert_eq!(evs1[2]["delta"]["text"], "Hello ");
        assert_eq!(evs1[3]["delta"]["text"], "world!");
        assert!(r1.wire_sse.contains("event: content_block_delta"));

        let r2 = tr.finish(true);
        let evs2: Vec<Value> = serde_json::from_str(&r2.events_json).unwrap();
        assert_eq!(evs2[0]["type"], "content_block_stop");
        assert_eq!(evs2[1]["type"], "message_delta");
        assert_eq!(evs2[1]["delta"]["stop_reason"], "end_turn");
        assert_eq!(evs2[2]["type"], "message_stop");
    }

    #[test]
    fn test_count_tokens() {
        assert_eq!(count_tokens(""), 0);
        assert_eq!(count_tokens("hello world"), 4);
        assert_eq!(count_tokens("function foo(x, y) { return x + y; }"), 16);
    }
}
