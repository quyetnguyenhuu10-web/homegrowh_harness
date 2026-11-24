//! Native Terminal reply wire: bounded definite-length CBOR, with byte strings
//! distinct from text and arrays. Native nlohmann JSON CBOR uses this subset.
use crate::dependencies::error_contract::HhError;
use serde_json::{Map, Number, Value};
use std::collections::BTreeMap;

pub const CHUNK_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_REPLY_BYTES: usize = 256 * 1024 * 1024;
const MAX_NODES: usize = 1_048_576;
const MAX_DEPTH: usize = 128;

#[derive(Clone, Debug, PartialEq)]
pub enum CborValue {
    Null,
    Undefined,
    Bool(bool),
    Unsigned(u64),
    Negative(i128),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
    Array(Vec<CborValue>),
    Map(BTreeMap<String, CborValue>),
}
impl CborValue {
    pub fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Map(m) => m.get(key),
            _ => None,
        }
    }
    pub fn text(&self) -> Option<&str> {
        match self {
            Self::Text(s) => Some(s),
            _ => None,
        }
    }
    pub fn unsigned(&self) -> Option<u64> {
        match self {
            Self::Unsigned(n) => Some(*n),
            _ => None,
        }
    }
    pub fn boolean(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub fn map(items: impl IntoIterator<Item = (impl Into<String>, CborValue)>) -> Self {
        Self::Map(items.into_iter().map(|(k, v)| (k.into(), v)).collect())
    }
    pub fn from_json(v: Value) -> Result<Self, HhError> {
        Ok(match v {
            Value::Null => Self::Null,
            Value::Bool(b) => Self::Bool(b),
            Value::String(s) => Self::Text(s),
            Value::Number(n) => {
                if let Some(v) = n.as_u64() {
                    Self::Unsigned(v)
                } else if let Some(v) = n.as_i64() {
                    Self::Negative(v.into())
                } else if let Some(v) = n.as_f64() {
                    Self::Float(v)
                } else {
                    return Err(fault("Invalid native terminal CBOR number"));
                }
            }
            Value::Array(v) => Self::Array(
                v.into_iter()
                    .map(Self::from_json)
                    .collect::<Result<_, _>>()?,
            ),
            Value::Object(v) => Self::Map(
                v.into_iter()
                    .map(|(k, v)| Ok((k, Self::from_json(v)?)))
                    .collect::<Result<_, HhError>>()?,
            ),
        })
    }
    pub fn into_json(self) -> Result<Value, HhError> {
        Ok(match self {
            Self::Null => Value::Null,
            Self::Bool(b) => Value::Bool(b),
            Self::Text(s) => Value::String(s),
            Self::Unsigned(n) => Value::Number(n.into()),
            Self::Negative(n) => Value::Number(
                n.to_string()
                    .parse()
                    .map_err(|_| fault("Invalid native terminal CBOR number"))?,
            ),
            Self::Float(n) => Value::Number(
                Number::from_f64(n).ok_or_else(|| fault("Invalid native terminal CBOR number"))?,
            ),
            Self::Array(a) => Value::Array(
                a.into_iter()
                    .map(Self::into_json)
                    .collect::<Result<_, _>>()?,
            ),
            Self::Map(m) => Value::Object(
                m.into_iter()
                    .map(|(k, v)| Ok((k, v.into_json()?)))
                    .collect::<Result<Map<_, _>, HhError>>()?,
            ),
            Self::Bytes(_) | Self::Undefined => {
                return Err(fault(
                    "Native terminal CBOR value is not JSON representable",
                ));
            }
        })
    }
}
impl From<&str> for CborValue {
    fn from(s: &str) -> Self {
        Self::Text(s.into())
    }
}
impl From<String> for CborValue {
    fn from(s: String) -> Self {
        Self::Text(s)
    }
}

pub(crate) fn fault(message: &str) -> HhError {
    HhError::new(
        "chat_workspace",
        "terminal_command",
        "protocol_error",
        message,
    )
}
fn wire_error(message: &str, offset: usize) -> HhError {
    let mut e = HhError::new(
        "chat_workspace",
        "terminal_cbor_decode",
        "protocol_error",
        message,
    );
    e.data.push(serde_json::json!({"offset":offset}));
    e
}
struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
    nodes: usize,
}
impl<'a> Reader<'a> {
    fn error(&self, msg: &str) -> HhError {
        wire_error(msg, self.pos)
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], HhError> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|n| *n <= self.bytes.len())
            .ok_or_else(|| self.error("Truncated native terminal CBOR"))?;
        let b = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(b)
    }
    fn byte(&mut self) -> Result<u8, HhError> {
        Ok(self.take(1)?[0])
    }
    fn arg(&mut self, a: u8) -> Result<u64, HhError> {
        Ok(match a {
            0..=23 => u64::from(a),
            24 => u64::from(self.byte()?),
            25 => u64::from(u16::from_be_bytes(self.take(2)?.try_into().unwrap())),
            26 => u64::from(u32::from_be_bytes(self.take(4)?.try_into().unwrap())),
            27 => u64::from_be_bytes(self.take(8)?.try_into().unwrap()),
            _ => return Err(self.error("Unsupported native terminal CBOR argument")),
        })
    }
    fn length(&mut self, a: u8) -> Result<usize, HhError> {
        usize::try_from(self.arg(a)?)
            .map_err(|_| self.error("Native terminal CBOR length overflow"))
    }
    fn value(&mut self, depth: usize) -> Result<CborValue, HhError> {
        self.nodes += 1;
        if depth > MAX_DEPTH || self.nodes > MAX_NODES {
            return Err(self.error("Native terminal CBOR structural limit exceeded"));
        }
        let head = self.byte()?;
        let a = head & 31;
        Ok(match head >> 5 {
            0 => CborValue::Unsigned(self.arg(a)?),
            1 => CborValue::Negative(-1 - i128::from(self.arg(a)?)),
            2 => {
                let n = self.length(a)?;
                CborValue::Bytes(self.take(n)?.to_vec())
            }
            3 => {
                let n = self.length(a)?;
                let b = self.take(n)?;
                CborValue::Text(
                    std::str::from_utf8(b)
                        .map_err(|_| self.error("Invalid native terminal CBOR UTF-8"))?
                        .into(),
                )
            }
            4 => {
                let n = self.length(a)?;
                if n > MAX_NODES - self.nodes || n > self.bytes.len() - self.pos {
                    return Err(
                        self.error("Native terminal CBOR array length exceeds available input")
                    );
                }
                let mut items = Vec::new();
                for _ in 0..n {
                    items.push(self.value(depth + 1)?);
                }
                CborValue::Array(items)
            }
            5 => {
                let n = self.length(a)?;
                if n > (MAX_NODES - self.nodes) / 2 || n > (self.bytes.len() - self.pos) / 2 {
                    return Err(
                        self.error("Native terminal CBOR map length exceeds available input")
                    );
                }
                let mut map = BTreeMap::new();
                for _ in 0..n {
                    let CborValue::Text(key) = self.value(depth + 1)? else {
                        return Err(self.error("Native terminal CBOR map key is not text"));
                    };
                    let value = self.value(depth + 1)?;
                    if map.insert(key, value).is_some() {
                        return Err(self.error("Duplicate native terminal CBOR map key"));
                    }
                }
                CborValue::Map(map)
            }
            6 => {
                let tag = self.arg(a)?;
                let value = self.value(depth + 1)?;
                match (tag, value) {
                    (64, CborValue::Bytes(b)) => CborValue::Bytes(b),
                    (55799, v) => v,
                    _ => return Err(self.error("Unsupported native terminal CBOR tag")),
                }
            }
            7 => match a {
                20 => CborValue::Bool(false),
                21 => CborValue::Bool(true),
                22 => CborValue::Null,
                23 => CborValue::Undefined,
                25 => {
                    let bits = u16::from_be_bytes(self.take(2)?.try_into().unwrap());
                    let sign = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
                    let exp = ((bits >> 10) & 31) as i32;
                    let frac = f64::from(bits & 1023);
                    CborValue::Float(
                        sign * match exp {
                            0 => frac * 2f64.powi(-24),
                            31 if frac == 0.0 => f64::INFINITY,
                            31 => f64::NAN,
                            _ => (1.0 + frac / 1024.0) * 2f64.powi(exp - 15),
                        },
                    )
                }
                26 => CborValue::Float(f64::from(f32::from_bits(u32::from_be_bytes(
                    self.take(4)?.try_into().unwrap(),
                )))),
                27 => CborValue::Float(f64::from_bits(u64::from_be_bytes(
                    self.take(8)?.try_into().unwrap(),
                ))),
                _ => return Err(self.error("Unsupported native terminal CBOR simple value")),
            },
            _ => unreachable!(),
        })
    }
}
pub fn decode_cbor(bytes: &[u8]) -> Result<CborValue, HhError> {
    if bytes.len() > MAX_REPLY_BYTES {
        return Err(wire_error("Native terminal CBOR byte limit exceeded", 0));
    }
    let mut r = Reader {
        bytes,
        pos: 0,
        nodes: 0,
    };
    let v = r.value(0)?;
    if r.pos != bytes.len() {
        return Err(r.error("Trailing native terminal CBOR bytes"));
    }
    Ok(v)
}
fn head(out: &mut Vec<u8>, kind: u8, n: u64) {
    match n {
        0..=23 => out.push(kind | n as u8),
        24..=255 => out.extend([kind | 24, n as u8]),
        256..=65535 => {
            out.push(kind | 25);
            out.extend((n as u16).to_be_bytes())
        }
        65536..=4294967295 => {
            out.push(kind | 26);
            out.extend((n as u32).to_be_bytes())
        }
        _ => {
            out.push(kind | 27);
            out.extend(n.to_be_bytes())
        }
    }
}
fn encode(
    v: &CborValue,
    out: &mut Vec<u8>,
    depth: usize,
    nodes: &mut usize,
) -> Result<(), HhError> {
    *nodes += 1;
    if depth > MAX_DEPTH || *nodes > MAX_NODES {
        return Err(fault("Native terminal CBOR structural limit exceeded"));
    }
    let reserve = match v {
        CborValue::Text(s) => s.len(),
        CborValue::Bytes(b) => b.len(),
        _ => 0,
    };
    if reserve.saturating_add(out.len()).saturating_add(9) > MAX_REPLY_BYTES {
        return Err(fault("Native terminal CBOR byte limit exceeded"));
    }
    match v {
        CborValue::Null => out.push(0xf6),
        CborValue::Undefined => out.push(0xf7),
        CborValue::Bool(b) => out.push(if *b { 0xf5 } else { 0xf4 }),
        CborValue::Unsigned(n) => head(out, 0, *n),
        CborValue::Negative(n) => {
            let n = n
                .checked_neg()
                .and_then(|v| v.checked_sub(1))
                .and_then(|v| u64::try_from(v).ok())
                .ok_or_else(|| fault("Invalid native terminal CBOR negative integer"))?;
            head(out, 32, n)
        }
        CborValue::Float(n) => {
            out.push(0xfb);
            out.extend(n.to_bits().to_be_bytes())
        }
        CborValue::Text(s) => {
            head(out, 96, s.len() as u64);
            out.extend(s.as_bytes())
        }
        CborValue::Bytes(b) => {
            head(out, 64, b.len() as u64);
            out.extend(b)
        }
        CborValue::Array(a) => {
            head(out, 128, a.len() as u64);
            for v in a {
                encode(v, out, depth + 1, nodes)?;
            }
        }
        CborValue::Map(m) => {
            head(out, 160, m.len() as u64);
            for (k, v) in m {
                encode(&CborValue::Text(k.clone()), out, depth + 1, nodes)?;
                encode(v, out, depth + 1, nodes)?;
            }
        }
    }
    Ok(())
}
pub fn encode_cbor(v: &CborValue) -> Result<Vec<u8>, HhError> {
    let mut out = Vec::new();
    encode(v, &mut out, 0, &mut 0)?;
    Ok(out)
}
pub struct ChatTerminalReplyAssembler {
    request_id: String,
    total: Option<usize>,
    next_index: u64,
    bytes: Vec<u8>,
    finished: bool,
}
impl ChatTerminalReplyAssembler {
    pub fn new(request_id: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            total: None,
            next_index: 0,
            bytes: Vec::new(),
            finished: false,
        }
    }
    pub fn accept(&mut self, payload: &[u8]) -> Result<Option<CborValue>, HhError> {
        if self.finished {
            return Err(fault("Native terminal reply assembler is closed"));
        }
        let result = self.accept_inner(payload);
        if !matches!(&result, Ok(None)) {
            self.finished = true;
            self.bytes = Vec::new();
        }
        result
    }
    fn accept_inner(&mut self, payload: &[u8]) -> Result<Option<CborValue>, HhError> {
        let frame = decode_cbor(payload)?;
        if frame.get("terminal_reply_chunk").is_none() {
            if self.total.is_some() {
                return Err(fault("Terminal multipart reply interrupted"));
            }
            return Ok(Some(frame));
        }
        let invalid = || fault("Invalid native terminal multipart sequence");
        let total = frame
            .get("total_bytes")
            .and_then(CborValue::unsigned)
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(invalid)?;
        let final_frame = frame
            .get("final")
            .and_then(CborValue::boolean)
            .ok_or_else(invalid)?;
        let Some(CborValue::Bytes(bytes)) = frame.get("bytes") else {
            return Err(invalid());
        };
        if frame
            .get("terminal_reply_chunk")
            .and_then(CborValue::unsigned)
            != Some(1)
            || frame.get("request_id").and_then(CborValue::text) != Some(self.request_id.as_str())
            || frame.get("index").and_then(CborValue::unsigned) != Some(self.next_index)
            || total <= CHUNK_BYTES
            || total > MAX_REPLY_BYTES
            || self.total.is_some_and(|old| old != total)
            || bytes.is_empty()
            || bytes.len() > CHUNK_BYTES
            || bytes.len() > total.saturating_sub(self.bytes.len())
        {
            return Err(invalid());
        }
        let received = self.bytes.len() + bytes.len();
        if final_frame != (received == total) {
            return Err(fault("Invalid native terminal multipart completion"));
        }
        self.bytes.try_reserve(bytes.len()).map_err(|e| {
            HhError::from_std_error("chat_workspace", "terminal_reply_assemble", &e)
        })?;
        self.bytes.extend(bytes);
        self.total = Some(total);
        self.next_index += 1;
        if final_frame {
            Ok(Some(decode_cbor(&self.bytes)?))
        } else {
            Ok(None)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_cbor_bytes_and_numeric_wire() {
        let raw = [
            0xa2, 0x61, b'x', 0x42, 0x00, 0xff, 0x61, b'y', 0x1b, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff,
        ];
        let v = decode_cbor(&raw).unwrap();
        assert_eq!(v.get("x"), Some(&CborValue::Bytes(vec![0, 255])));
        assert_eq!(v.get("y").and_then(CborValue::unsigned), Some(u64::MAX));
        assert_eq!(decode_cbor(&encode_cbor(&v).unwrap()).unwrap(), v);
        assert!(decode_cbor(&[0xa2, 0x61, b'x', 0xf6, 0x61, b'x', 0xf6]).is_err());
        assert!(decode_cbor(&[0x5a, 0xff, 0xff, 0xff, 0xff]).is_err());
    }
    fn chunk(index: u64, total: usize, final_frame: bool, bytes: Vec<u8>) -> Vec<u8> {
        encode_cbor(&CborValue::map([
            ("terminal_reply_chunk", CborValue::Unsigned(1)),
            ("request_id", "r".into()),
            ("index", CborValue::Unsigned(index)),
            ("total_bytes", CborValue::Unsigned(total as u64)),
            ("final", CborValue::Bool(final_frame)),
            ("bytes", CborValue::Bytes(bytes)),
        ]))
        .unwrap()
    }
    #[test]
    fn multipart_and_failure_terminal_state() {
        let v = CborValue::Text("x".repeat(CHUNK_BYTES));
        let wire = encode_cbor(&v).unwrap();
        let first = chunk(0, wire.len(), false, wire[..CHUNK_BYTES].to_vec());
        let last = chunk(1, wire.len(), true, wire[CHUNK_BYTES..].to_vec());
        let mut a = ChatTerminalReplyAssembler::new("r");
        assert_eq!(a.accept(&first).unwrap(), None);
        assert_eq!(a.accept(&last).unwrap(), Some(v));
        assert!(a.accept(&last).is_err());
        let mut b = ChatTerminalReplyAssembler::new("r");
        b.accept(&first).unwrap();
        assert!(b.accept(&chunk(1, wire.len(), true, vec![0])).is_err());
        assert!(b.accept(&last).is_err());
    }
}
