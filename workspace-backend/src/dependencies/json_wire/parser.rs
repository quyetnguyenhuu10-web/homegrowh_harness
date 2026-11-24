//! Finite JSON token processing. No state outside the input/cursor and no
//! runtime/transport authority. Strings retain all escaped UTF-16 code units.
use super::{WireNumber, WireObject, WireText, WireValue};
use serde::de::Error as _;

// Retain the previous candidate bound. Deep JS input parity remains an
// explicitly open independent-verification item; no new width/size bound.
const MAX_DEPTH: usize = 128;

pub(super) fn parse(text: &str) -> Result<WireValue, serde_json::Error> {
    let mut p = Parser { text, pos: 0 };
    let value = p.value(0)?;
    p.space();
    if p.pos != text.len() {
        return Err(p.error("trailing JSON data"));
    }
    Ok(value)
}

struct Parser<'a> {
    text: &'a str,
    pos: usize,
}

impl Parser<'_> {
    fn error(&self, message: &str) -> serde_json::Error {
        serde_json::Error::custom(format!("{message} at byte {}", self.pos))
    }
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.pos).copied()
    }
    fn eat(&mut self, byte: u8) -> bool {
        if self.peek() == Some(byte) {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
            self.pos += 1;
        }
    }
    fn literal(&mut self, literal: &str) -> Result<(), serde_json::Error> {
        if self.text[self.pos..].starts_with(literal) {
            self.pos += literal.len();
            Ok(())
        } else {
            Err(self.error("invalid JSON literal"))
        }
    }
    fn value(&mut self, depth: usize) -> Result<WireValue, serde_json::Error> {
        if depth >= MAX_DEPTH {
            return Err(self.error("JSON nesting exceeds 128"));
        }
        self.space();
        match self.peek() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => self.string().map(WireValue::String),
            Some(b't') => {
                self.literal("true")?;
                Ok(WireValue::Bool(true))
            }
            Some(b'f') => {
                self.literal("false")?;
                Ok(WireValue::Bool(false))
            }
            Some(b'n') => {
                self.literal("null")?;
                Ok(WireValue::Null)
            }
            Some(b'-' | b'0'..=b'9') => self.number().map(WireValue::Number),
            _ => Err(self.error("invalid JSON token")),
        }
    }
    fn object(&mut self, depth: usize) -> Result<WireValue, serde_json::Error> {
        self.pos += 1;
        let mut object = WireObject::new();
        self.space();
        if self.eat(b'}') {
            return Ok(WireValue::Object(object));
        }
        loop {
            self.space();
            let key = self.string()?;
            self.space();
            if !self.eat(b':') {
                return Err(self.error("expected object colon"));
            }
            // JSON.parse last value wins; an overwrite does not move the key.
            object.insert(key, self.value(depth + 1)?);
            self.space();
            if self.eat(b'}') {
                return Ok(WireValue::Object(object));
            }
            if !self.eat(b',') {
                return Err(self.error("expected object comma"));
            }
        }
    }
    fn array(&mut self, depth: usize) -> Result<WireValue, serde_json::Error> {
        self.pos += 1;
        let mut items = Vec::new();
        self.space();
        if self.eat(b']') {
            return Ok(WireValue::Array(items));
        }
        loop {
            items.push(self.value(depth + 1)?);
            self.space();
            if self.eat(b']') {
                return Ok(WireValue::Array(items));
            }
            if !self.eat(b',') {
                return Err(self.error("expected array comma"));
            }
        }
    }
    fn string(&mut self) -> Result<WireText, serde_json::Error> {
        if !self.eat(b'"') {
            return Err(self.error("expected JSON string"));
        }
        let mut start = self.pos;
        let mut units: Option<Vec<u16>> = None;
        loop {
            match self.peek() {
                Some(b'"') => {
                    let tail = &self.text[start..self.pos];
                    self.pos += 1;
                    return match units {
                        None => Ok(tail.into()),
                        Some(mut units) => {
                            units.extend(tail.encode_utf16());
                            Ok(WireText::from_utf16(units))
                        }
                    };
                }
                Some(b'\\') => {
                    let units = units.get_or_insert_with(Vec::new);
                    units.extend(self.text[start..self.pos].encode_utf16());
                    self.pos += 1;
                    let escaped = self.peek().ok_or_else(|| self.error("truncated escape"))?;
                    self.pos += 1;
                    let unit = match escaped {
                        b'"' => 0x22,
                        b'\\' => 0x5c,
                        b'/' => 0x2f,
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        b'u' => {
                            let mut unit = 0u16;
                            for _ in 0..4 {
                                let digit = match self.peek() {
                                    Some(b @ b'0'..=b'9') => b - b'0',
                                    Some(b @ b'a'..=b'f') => b - b'a' + 10,
                                    Some(b @ b'A'..=b'F') => b - b'A' + 10,
                                    _ => return Err(self.error("invalid UTF-16 escape")),
                                };
                                unit = unit * 16 + u16::from(digit);
                                self.pos += 1;
                            }
                            unit
                        }
                        _ => return Err(self.error("invalid string escape")),
                    };
                    units.push(unit);
                    start = self.pos;
                }
                Some(0..=31) => return Err(self.error("unescaped control character")),
                Some(_) => self.pos += 1,
                None => return Err(self.error("unterminated string")),
            }
        }
    }
    fn digits(&mut self) -> usize {
        let start = self.pos;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
        self.pos - start
    }
    fn number(&mut self) -> Result<WireNumber, serde_json::Error> {
        let start = self.pos;
        self.eat(b'-');
        if self.eat(b'0') {
            if matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(self.error("leading zero"));
            }
        } else if self.digits() == 0 {
            return Err(self.error("expected integer digits"));
        }
        if self.eat(b'.') && self.digits() == 0 {
            return Err(self.error("expected fraction digits"));
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if self.digits() == 0 {
                return Err(self.error("expected exponent digits"));
            }
        }
        let token = &self.text[start..self.pos];
        // Grammar above prevents accepting Rust-only spellings (NaN, +1,
        // inf, etc.). Rust parsing computes the binary64 observation, while
        // the original exact JSON token remains owned by WireNumber.
        let observed = token
            .parse::<f64>()
            .map_err(|_| self.error("invalid number"))?;
        Ok(WireNumber::observed(token, observed))
    }
}
