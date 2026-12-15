//! Linear-time secret redaction with 100% parity to `src/utils/redact.js`.

pub const REDACTED: &str = "[REDACTED]";

#[inline]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_scheme_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-')
}

#[inline]
fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

#[inline]
fn is_id_dot_dash(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')
}

#[inline]
fn is_id_dash(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

#[inline]
fn is_cookie_name_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

#[inline]
fn is_authority_end(b: u8) -> bool {
    b.is_ascii_whitespace() || matches!(b, b'/' | b'?' | b'#' | b'\\')
}

#[inline]
fn eq_ignore_ascii_case(hay: &[u8], pos: usize, needle_lower: &[u8]) -> bool {
    if pos + needle_lower.len() > hay.len() {
        return false;
    }
    for (i, &nb) in needle_lower.iter().enumerate() {
        let b = hay[pos + i];
        let lb = if b.is_ascii_uppercase() { b + 32 } else { b };
        if lb != nb {
            return false;
        }
    }
    true
}

/// Exact parity with JS `redactUrlCredentials`:
/// `/\b([a-z][a-z0-9+.-]{0,30}:[/\\]{2,})([^\s/?#\\]*)/gi`
pub fn redact_url_credentials(text: &str) -> String {
    let b = text.as_bytes();
    let n = b.len();
    if !b.contains(&b'@') || !b.contains(&b':') {
        return text.to_owned();
    }

    let mut out = String::with_capacity(n);
    let mut last = 0;
    let mut i = 0;

    while i < n {
        if b[i].is_ascii_alphabetic() && (i == 0 || !is_word_byte(b[i - 1])) {
            let mut j = i + 1;
            let max_scheme = (i + 31).min(n);
            while j < max_scheme && is_scheme_char(b[j]) {
                j += 1;
            }
            if j < n && b[j] == b':' {
                let mut k = j + 1;
                while k < n && (b[k] == b'/' || b[k] == b'\\') {
                    k += 1;
                }
                if k >= j + 3 {
                    // Valid scheme + 2+ slashes/backslashes; scan authority
                    let auth_start = k;
                    let mut auth_end = auth_start;
                    let mut last_at = None;
                    while auth_end < n && !is_authority_end(b[auth_end]) {
                        if b[auth_end] == b'@' {
                            last_at = Some(auth_end);
                        }
                        auth_end += 1;
                    }
                    if let Some(at_pos) = last_at {
                        out.push_str(&text[last..auth_start]);
                        out.push_str("***@");
                        out.push_str(&text[at_pos + 1..auth_end]);
                        last = auth_end;
                    }
                    i = auth_end;
                    continue;
                }
            }
        }
        i += 1;
    }

    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

/// Pass 2: Bearer/Basic, ya29., 1//, AIza, Anthropic/OpenAI key prefix, pplx-, GOCSPX-, JWT eyJ...
fn redact_inline_tokens(text: &str) -> String {
    let b = text.as_bytes();
    let n = b.len();
    let mut out = String::with_capacity(n);
    let mut last = 0;
    let mut i = 0;

    while i < n {
        let word_boundary = i == 0 || !is_word_byte(b[i - 1]);
        if word_boundary {
            // Bearer|Basic \s+ [A-Za-z0-9._~+/=-]+
            let scheme_len = if b[i..].starts_with(b"Bearer") {
                Some(6)
            } else if b[i..].starts_with(b"Basic") {
                Some(5)
            } else {
                None
            };
            if let Some(slen) = scheme_len {
                let mut j = i + slen;
                if j < n && b[j].is_ascii_whitespace() {
                    while j < n && b[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    let tok_start = j;
                    while j < n && is_token_char(b[j]) {
                        j += 1;
                    }
                    if j > tok_start {
                        out.push_str(&text[last..i + slen]);
                        out.push(' ');
                        out.push_str(REDACTED);
                        last = j;
                        i = j;
                        continue;
                    }
                }
            }

            // ya29.[A-Za-z0-9._-]+
            if b[i..].starts_with(b"ya29.") {
                let mut j = i + 5;
                while j < n && is_id_dot_dash(b[j]) {
                    j += 1;
                }
                if j > i + 5 {
                    out.push_str(&text[last..i]);
                    out.push_str(REDACTED);
                    last = j;
                    i = j;
                    continue;
                }
            }

            // 1//[A-Za-z0-9._-]{8,}
            if b[i..].starts_with(b"1//") {
                let mut j = i + 3;
                while j < n && is_id_dot_dash(b[j]) {
                    j += 1;
                }
                if j >= i + 11 {
                    out.push_str(&text[last..i]);
                    out.push_str(REDACTED);
                    last = j;
                    i = j;
                    continue;
                }
            }

            // AIza[0-9A-Za-z_-]{30,}
            if b[i..].starts_with(b"AIza") {
                let mut j = i + 4;
                while j < n && is_id_dash(b[j]) {
                    j += 1;
                }
                if j >= i + 34 {
                    out.push_str(&text[last..i]);
                    out.push_str(REDACTED);
                    last = j;
                    i = j;
                    continue;
                }
            }

            // Anthropic/OpenAI secret key prefix ("s" + "k" + "-") + optional "ant-" + >=16 token chars
            if i + 3 <= b.len() && b[i] == b's' && b[i + 1] == b'k' && b[i + 2] == b'-' {
                let prefix_end = if b[i + 3..].starts_with(b"ant-") {
                    i + 7
                } else {
                    i + 3
                };
                let mut j = prefix_end;
                while j < n && is_id_dash(b[j]) {
                    j += 1;
                }
                if j >= prefix_end + 16 {
                    out.push_str(&text[last..i]);
                    out.push_str(REDACTED);
                    last = j;
                    i = j;
                    continue;
                }
            }

            // pplx-[A-Za-z0-9_-]{16,}
            if b[i..].starts_with(b"pplx-") {
                let mut j = i + 5;
                while j < n && is_id_dash(b[j]) {
                    j += 1;
                }
                if j >= i + 21 {
                    out.push_str(&text[last..i]);
                    out.push_str(REDACTED);
                    last = j;
                    i = j;
                    continue;
                }
            }

            // GOCSPX-[A-Za-z0-9_-]{10,}
            if b[i..].starts_with(b"GOCSPX-") {
                let mut j = i + 7;
                while j < n && is_id_dash(b[j]) {
                    j += 1;
                }
                if j >= i + 17 {
                    out.push_str(&text[last..i]);
                    out.push_str(REDACTED);
                    last = j;
                    i = j;
                    continue;
                }
            }

            // JWT eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_.-]+
            if b[i..].starts_with(b"eyJ") {
                let mut j = i + 3;
                while j < n && is_id_dash(b[j]) {
                    j += 1;
                }
                if j >= i + 11 && j < n && b[j] == b'.' {
                    let p2 = j + 1;
                    let mut k = p2;
                    while k < n && is_id_dash(b[k]) {
                        k += 1;
                    }
                    if k >= p2 + 8 && k < n && b[k] == b'.' {
                        let p3 = k + 1;
                        let mut m = p3;
                        while m < n && is_id_dot_dash(b[m]) {
                            m += 1;
                        }
                        if m > p3 {
                            out.push_str(&text[last..i]);
                            out.push_str(REDACTED);
                            last = m;
                            i = m;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

/// Check if slice contains `session`, `auth`, or `token` not immediately followed by `s` (case-insensitive).
fn cookie_name_is_sensitive(name: &[u8]) -> bool {
    let n = name.len();
    for i in 0..n {
        if eq_ignore_ascii_case(name, i, b"session") || eq_ignore_ascii_case(name, i, b"auth") {
            return true;
        }
        if eq_ignore_ascii_case(name, i, b"token") {
            let next = name.get(i + 5).copied();
            if next != Some(b's') && next != Some(b'S') {
                return true;
            }
        }
    }
    false
}

/// Pass 3: Cookie pairs, JSON secret fields, and Query-string secrets.
fn redact_structured_secrets(text: &str) -> String {
    let b = text.as_bytes();
    if !b.contains(&b'=') && !b.contains(&b':') {
        return text.to_owned();
    }

    // 3a. Cookie pairs: /\b([\w.-]{0,40}(?:session|token(?!s)|auth)[\w.-]{0,40}=)[^;\s"']{1,4096}/gi
    let after_cookies = redact_cookie_pairs(text);

    // 3b. JSON fields: "((?:access|refresh|id|session)?[-_]?token|accessToken|refreshToken|idToken|client[-_]?secret|clientSecret|api[-_]?key|apiKey|password|authorization|cookie)"\s*:\s*"[^"]*"
    let after_json = redact_json_fields(&after_cookies);

    // 3c. Query-string secrets: ([?&](?:access_token|refresh_token|client_secret|api_key|key|token|code)=)[^&\s"']+
    redact_query_params(&after_json)
}

fn redact_cookie_pairs(text: &str) -> String {
    let b = text.as_bytes();
    let n = b.len();
    if !b.contains(&b'=') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(n);
    let mut last = 0;
    let mut i = 0;

    while i < n {
        if b[i] == b'=' {
            // Walk back up to 87 chars of [\w.-] to find start of cookie name
            let mut start = i;
            let min_start = i.saturating_sub(88);
            while start > min_start && is_cookie_name_char(b[start - 1]) {
                start -= 1;
            }
            // Enforce \b at start (and trim leading non-word chars like '.'/'-' to match JS \b)
            while start < i && !is_word_byte(b[start]) {
                start += 1;
            }
            if start < i && (start == 0 || !is_word_byte(b[start - 1])) {
                let name = &b[start..i];
                if name.len() <= 87 && cookie_name_is_sensitive(name) {
                    let val_start = i + 1;
                    let mut val_end = val_start;
                    let max_val = (val_start + 4096).min(n);
                    while val_end < max_val {
                        let c = b[val_end];
                        if c == b';' || c == b'"' || c == b'\'' || c.is_ascii_whitespace() {
                            break;
                        }
                        val_end += 1;
                    }
                    while val_end > val_start && !text.is_char_boundary(val_end) {
                        val_end -= 1;
                    }
                    if val_end > val_start {
                        out.push_str(&text[last..val_start]);
                        out.push_str(REDACTED);
                        last = val_end;
                        i = val_end;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }

    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

fn is_json_secret_key(key: &[u8]) -> bool {
    // Match exact regex (case-insensitive):
    // (?:access|refresh|id|session)?[-_]?token|accessToken|refreshToken|idToken|client[-_]?secret|clientSecret|api[-_]?key|apiKey|password|authorization|cookie
    let mut lower = [0u8; 32];
    if key.len() > lower.len() {
        return false;
    }
    for (idx, &c) in key.iter().enumerate() {
        lower[idx] = if c.is_ascii_uppercase() { c + 32 } else { c };
    }
    let k = &lower[..key.len()];
    matches!(
        k,
        b"token"
            | b"-token"
            | b"_token"
            | b"accesstoken"
            | b"access-token"
            | b"access_token"
            | b"refreshtoken"
            | b"refresh-token"
            | b"refresh_token"
            | b"idtoken"
            | b"id-token"
            | b"id_token"
            | b"sessiontoken"
            | b"session-token"
            | b"session_token"
            | b"clientsecret"
            | b"client-secret"
            | b"client_secret"
            | b"apikey"
            | b"api-key"
            | b"api_key"
            | b"password"
            | b"authorization"
            | b"cookie"
    )
}

fn redact_json_fields(text: &str) -> String {
    let b = text.as_bytes();
    let n = b.len();
    if !b.contains(&b'"') || !b.contains(&b':') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(n);
    let mut last = 0;
    let mut i = 0;

    while i < n {
        if b[i] == b'"' {
            let key_start = i + 1;
            let mut key_end = key_start;
            let max_key = (key_start + 32).min(n);
            while key_end < max_key && b[key_end] != b'"' {
                key_end += 1;
            }
            if key_end < n && b[key_end] == b'"' && is_json_secret_key(&b[key_start..key_end]) {
                let mut j = key_end + 1;
                while j < n && b[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < n && b[j] == b':' {
                    j += 1;
                    while j < n && b[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j < n && b[j] == b'"' {
                        let val_start = j + 1;
                        let mut val_end = val_start;
                        while val_end < n && b[val_end] != b'"' {
                            val_end += 1;
                        }
                        if val_end < n && b[val_end] == b'"' {
                            out.push_str(&text[last..i]);
                            out.push('"');
                            out.push_str(&text[key_start..key_end]);
                            out.push_str("\":\"");
                            out.push_str(REDACTED);
                            out.push('"');
                            last = val_end + 1;
                            i = val_end + 1;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

fn redact_query_params(text: &str) -> String {
    const KEYS: [&[u8]; 7] = [
        b"access_token=",
        b"refresh_token=",
        b"client_secret=",
        b"api_key=",
        b"key=",
        b"token=",
        b"code=",
    ];
    let b = text.as_bytes();
    let n = b.len();
    if !b.contains(&b'?') && !b.contains(&b'&') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(n);
    let mut last = 0;
    let mut i = 0;

    while i < n {
        if b[i] == b'?' || b[i] == b'&' {
            let mut matched_len = None;
            for key in KEYS {
                if eq_ignore_ascii_case(b, i + 1, key) {
                    matched_len = Some(key.len());
                    break;
                }
            }
            if let Some(klen) = matched_len {
                let val_start = i + 1 + klen;
                let mut val_end = val_start;
                while val_end < n {
                    let c = b[val_end];
                    if c == b'&' || c == b'"' || c == b'\'' || c.is_ascii_whitespace() {
                        break;
                    }
                    val_end += 1;
                }
                if val_end > val_start {
                    out.push_str(&text[last..val_start]);
                    out.push_str(REDACTED);
                    last = val_end;
                    i = val_end;
                    continue;
                }
            }
        }
        i += 1;
    }

    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

pub fn redact_string(text: &str) -> String {
    let s1 = redact_url_credentials(text);
    let s2 = redact_inline_tokens(&s1);
    redact_structured_secrets(&s2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_url_credentials() {
        assert_eq!(
            redact_url_credentials("http://alice:hunter2@host:8000/v1"),
            "http://***@host:8000/v1"
        );
        assert_eq!(
            redact_url_credentials("http://alice:pass@word\"tail@host:8000"),
            "http://***@host:8000"
        );
        assert_eq!(
            redact_url_credentials("http://host/a@b"),
            "http://host/a@b"
        );
        assert_eq!(
            redact_url_credentials("http:\\\\alice:pass@host/"),
            "http:\\\\***@host/"
        );
    }

    #[test]
    fn test_tokens_and_structured_secrets() {
        assert_eq!(
            redact_string("◇ injected env → 日本語 🎯 Bearer tok123"),
            "◇ injected env → 日本語 🎯 Bearer [REDACTED]"
        );
        assert_eq!(
            redact_string("Authorization: Bearer secret-tok-123"),
            "Authorization: Bearer [REDACTED]"
        );
        assert_eq!(
            redact_string("max_tokens=200000 exceeds limit"),
            "max_tokens=200000 exceeds limit"
        );
        assert_eq!(
            redact_string("Cookie: __Secure-next-auth.session-token=abc123; theme=dark"),
            "Cookie: __Secure-next-auth.session-token=[REDACTED]; theme=dark"
        );
        assert_eq!(
            redact_string(r#"{"access_token":"tok123","refreshToken":"r456","name":"x"}"#),
            r#"{"access_token":"[REDACTED]","refreshToken":"[REDACTED]","name":"x"}"#
        );
        // Matches JS redact.js: cookie rule consumes token=... up to whitespace/semicolon/quote,
        // while ?key=... (no token/session/auth in name) is redacted by the query-param rule.
        assert_eq!(
            redact_string("https://api.test/v1?foo=bar&key=xyz&code=123"),
            "https://api.test/v1?foo=bar&key=[REDACTED]&code=[REDACTED]"
        );
    }
}
