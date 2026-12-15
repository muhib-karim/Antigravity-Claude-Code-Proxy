pub mod redact;
pub mod sse;

#[cfg(not(test))]
mod bindings {
    use napi::bindgen_prelude::Uint32Array;
    use napi_derive::napi;

    use crate::{redact, sse};

    #[napi(object)]
    pub struct SseFramesResult {
        pub frames: Vec<String>,
        pub remainder: String,
    }

    #[napi(object)]
    pub struct SignaturePair {
        pub tool_id: String,
        pub signature: String,
    }

    #[napi(object)]
    pub struct TranslatedChunkResult {
        pub events_json: String,
        pub wire_sse: String,
        pub signatures: Vec<SignaturePair>,
    }

    #[napi]
    pub struct NativeSseTranslator {
        inner: sse::GoogleSseTranslator,
    }

    #[napi]
    impl NativeSseTranslator {
        #[napi(constructor)]
        pub fn new(message_id: String, model: String, min_sig_len: u32) -> Self {
            Self {
                inner: sse::GoogleSseTranslator::new(message_id, model, min_sig_len as usize),
            }
        }

        #[napi]
        pub fn push_chunk(
            &mut self,
            chunk: String,
            flush: bool,
            emit_wire: bool,
        ) -> TranslatedChunkResult {
            let res = self.inner.push_chunk(&chunk, flush, emit_wire);
            TranslatedChunkResult {
                events_json: res.events_json,
                wire_sse: res.wire_sse,
                signatures: res
                    .signatures
                    .into_iter()
                    .map(|(tool_id, signature)| SignaturePair { tool_id, signature })
                    .collect(),
            }
        }

        #[napi]
        pub fn push_chunk_wire(&mut self, chunk: String, flush: bool) -> TranslatedChunkResult {
            let res = self.inner.push_chunk_wire_only(&chunk, flush);
            TranslatedChunkResult {
                events_json: res.events_json,
                wire_sse: res.wire_sse,
                signatures: res
                    .signatures
                    .into_iter()
                    .map(|(tool_id, signature)| SignaturePair { tool_id, signature })
                    .collect(),
            }
        }

        #[napi]
        pub fn finish_wire(&mut self) -> TranslatedChunkResult {
            let res = self.inner.finish_wire_only();
            TranslatedChunkResult {
                events_json: res.events_json,
                wire_sse: res.wire_sse,
                signatures: Vec::new(),
            }
        }

        #[napi]
        pub fn finish(&mut self, emit_wire: bool) -> TranslatedChunkResult {
            let res = self.inner.finish(emit_wire);
            TranslatedChunkResult {
                events_json: res.events_json,
                wire_sse: res.wire_sse,
                signatures: Vec::new(),
            }
        }
    }

    #[napi]
    pub fn extract_sse_data_frames(
        chunk: String,
        remainder: String,
        flush: bool,
    ) -> SseFramesResult {
        let (frames, rem) = sse::extract_sse_data_frames(&chunk, &remainder, flush);
        SseFramesResult {
            frames,
            remainder: rem,
        }
    }

    #[napi]
    pub fn count_tokens(text: String) -> u32 {
        sse::count_tokens(&text)
    }

    #[napi]
    pub fn count_tokens_batch(texts: Vec<String>) -> Uint32Array {
        let out: Vec<u32> = texts.iter().map(|s| sse::count_tokens(s)).collect();
        Uint32Array::new(out)
    }

    #[napi]
    pub fn redact_url_credentials(text: String) -> String {
        redact::redact_url_credentials(&text)
    }

    #[napi]
    pub fn redact_string(text: String) -> String {
        redact::redact_string(&text)
    }

    #[napi]
    pub fn redact_string_batch(texts: Vec<String>) -> Vec<String> {
        texts.iter().map(|s| redact::redact_string(s)).collect()
    }
}
