//! Bounded CBOR for the Native Session's CBOR payload carried inside Message Hub.
//!
//! Input and output are *single CBOR data items*, without a length prefix.
//! The Message Hub owns the outer u32-le length prefix and opaque payload.
//! The original Session JS uses cbor-x's default encode/decode; the C++
//! Session executable uses nlohmann::json::from_cbor/to_cbor.
//!
//! Exactly typed integers and binary data are represented explicitly because
//! JSON has no native BigInt/Buffer:
//!   {"$hh_type":"bigint","value":"18446744073709551615"}
//!   {"$hh_type":"bytes","base64":"AP8="}             (C++ CBOR byte string / Node Buffer)
//!   {"$hh_type":"bytes","base64":"AP8=","typed":"uint8"}
//!                                                   (cbor-x Uint8Array, tag 64)
//!   {"$hh_type":"undefined"}                         (cbor-x undefined)
//!   {"$hh_type":"float64","bits":"7ff8000000000000"} (nonfinite or -0)
//!
//! CBOR uint64/negative64 with 8-byte headers are preserved as BigInt even
//! when their magnitude fits into JavaScript's number range. This follows
//! cbor-x's explicit 64-bit integer encoding, while C++'s compact positive
//! ints are retained as JSON numeric values. Unknown tags, maps with nontext
//! keys, shared references, records, cycles and indefinite-length objects
//! are rejected before any Session authority is derived from the payload.

use std::collections::HashSet;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{Map, Number, Value};

use crate::error::HHError;

pub const MAX_CBOR_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_CBOR_DEPTH: usize = 64;
pub const MAX_CBOR_ITEMS: usize = 200_000;
pub const MAX_BIGNUM_BYTES: usize = 4096;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Lossless Native JSON/JS scalar representation. CBOR tags only become
/// variants when the supported original runtimes give them definite meaning.
#[derive(Clone, Debug, PartialEq)]
pub enum CborValue {
    Null,
    Undefined,
    Bool(bool),
    /// Text decimal integer; \`big_int\` remembers an original JS BigInt (or
    /// a 64-bit CBOR integer encoded with additional-info 27).
    Integer {
        decimal: String,
        big_int: bool,
    },
    /// IEEE-754 bits preserve -0, NaN payloads and infinities.
    Float64(u64),
    String(String),
    /// typed_uint8 corresponds to cbor-x tag 64; false to plain major type 2.
    Bytes {
        data: Vec<u8>,
        typed_uint8: bool,
    },
    Array(Vec<CborValue>),
    Object(Vec<(String, CborValue)>),
}

fn fail(operation: &str, message: impl Into<String>) -> HHError {
    HHError::new("session_runtime", operation, "protocol_error", message)
}

fn validate_decimal(text: &str) -> bool {
    let digits = text.strip_prefix('-').unwrap_or(text);
    !digits.is_empty()
        && digits.bytes().all(|byte| byte.is_ascii_digit())
        && (digits.len() <= 1 || !digits.starts_with('0'))
        && text != "-0"
}

fn tagged(fields: &Map<String, Value>) -> Result<Option<CborValue>, HHError> {
    let Some(marker) = fields.get("$hh_type") else {
        return Ok(None);
    };
    let kind = marker
        .as_str()
        .ok_or_else(|| fail("encode_cbor", "Invalid typed JSON marker"))?;
    match kind {
        "bigint" => {
            if fields.len() != 2 {
                return Err(fail("encode_cbor", "BigInt marker has unsupported fields"));
            }
            let number = fields
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| fail("encode_cbor", "BigInt marker must contain decimal text"))?;
            if !validate_decimal(number) {
                return Err(fail("encode_cbor", "Noncanonical BigInt decimal value"));
            }
            Ok(Some(CborValue::Integer {
                decimal: number.to_owned(),
                big_int: true,
            }))
        }
        "bytes" => {
            if fields.len() != 2 && fields.len() != 3 {
                return Err(fail("encode_cbor", "Bytes marker has unsupported fields"));
            }
            let raw = fields
                .get("base64")
                .and_then(Value::as_str)
                .ok_or_else(|| fail("encode_cbor", "Bytes marker requires base64"))?;
            if raw.len() > MAX_CBOR_BYTES {
                return Err(fail("encode_cbor", "Base64 bytes marker exceeds capacity"));
            }
            let data = BASE64
                .decode(raw)
                .map_err(|_| fail("encode_cbor", "Invalid byte marker base64"))?;
            if BASE64.encode(&data) != raw {
                return Err(fail("encode_cbor", "Noncanonical byte marker base64"));
            }
            let typed = match fields.get("typed") {
                None => false,
                Some(Value::String(kind)) if kind == "uint8" => true,
                _ => return Err(fail("encode_cbor", "Unknown byte marker typed encoding")),
            };
            if typed && fields.len() != 3 {
                return Err(fail("encode_cbor", "Malformed typed bytes marker"));
            }
            Ok(Some(CborValue::Bytes {
                data,
                typed_uint8: typed,
            }))
        }
        "undefined" if fields.len() == 1 => Ok(Some(CborValue::Undefined)),
        "float64" if fields.len() == 2 => {
            let hex = fields
                .get("bits")
                .and_then(Value::as_str)
                .ok_or_else(|| fail("encode_cbor", "float64 marker needs hex bit pattern"))?;
            if hex.len() != 16 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(fail("encode_cbor", "Invalid float64 hex bit pattern"));
            }
            let bits = u64::from_str_radix(hex, 16)
                .map_err(|_| fail("encode_cbor", "Invalid float64 bit pattern"))?;
            Ok(Some(CborValue::Float64(bits)))
        }
        _ => Err(fail(
            "encode_cbor",
            "Unknown or malformed typed JSON marker",
        )),
    }
}

fn from_json_at(value: &Value, depth: usize, count: &mut usize) -> Result<CborValue, HHError> {
    if depth > MAX_CBOR_DEPTH {
        return Err(fail("encode_cbor", "CBOR value depth exceeds limit"));
    }
    *count += 1;
    if *count > MAX_CBOR_ITEMS {
        return Err(fail("encode_cbor", "CBOR value count exceeds limit"));
    }
    match value {
        Value::Null => Ok(CborValue::Null),
        Value::Bool(b) => Ok(CborValue::Bool(*b)),
        Value::String(s) => Ok(CborValue::String(s.clone())),
        Value::Number(n) => {
            let literal = n.to_string();
            if !literal.bytes().any(|b| matches!(b, b'.' | b'e' | b'E')) {
                if let Ok(int) = literal.parse::<i64>() {
                    if int.unsigned_abs() <= MAX_SAFE_INTEGER {
                        return Ok(CborValue::Integer {
                            decimal: literal,
                            big_int: false,
                        });
                    }
                } else if let Ok(int) = literal.parse::<u64>() {
                    if int <= MAX_SAFE_INTEGER {
                        return Ok(CborValue::Integer {
                            decimal: literal,
                            big_int: false,
                        });
                    }
                }
                return Err(fail("encode_cbor", "Unsafe JSON integer; use typed BigInt"));
            }
            let float = literal
                .parse::<f64>()
                .map_err(|_| fail("encode_cbor", "JSON number is not a finite binary64 value"))?;
            if !float.is_finite()
                || (float == 0.0 && !literal.trim_start_matches('-').starts_with('0'))
            {
                return Err(fail(
                    "encode_cbor",
                    "JSON decimal cannot be represented safely",
                ));
            }
            Ok(CborValue::Float64(float.to_bits()))
        }
        Value::Array(items) => {
            if items.len() > MAX_CBOR_ITEMS {
                return Err(fail("encode_cbor", "CBOR array too large"));
            }
            let mut output = Vec::with_capacity(items.len());
            for item in items {
                output.push(from_json_at(item, depth + 1, count)?);
            }
            Ok(CborValue::Array(output))
        }
        Value::Object(fields) => {
            if let Some(tag) = tagged(fields)? {
                return Ok(tag);
            }
            if fields.len() > MAX_CBOR_ITEMS {
                return Err(fail("encode_cbor", "CBOR object too large"));
            }
            let mut output = Vec::with_capacity(fields.len());
            for (key, item) in fields {
                output.push((key.clone(), from_json_at(item, depth + 1, count)?));
            }
            Ok(CborValue::Object(output))
        }
    }
}

pub fn from_json(value: &Value) -> Result<CborValue, HHError> {
    from_json_at(value, 0, &mut 0)
}

fn marker(typ: &str, fields: &[(&str, Value)]) -> Value {
    let mut object = Map::new();
    object.insert("$hh_type".into(), Value::String(typ.into()));
    for (key, value) in fields {
        object.insert((*key).into(), value.clone());
    }
    Value::Object(object)
}

fn to_json_at(value: &CborValue, depth: usize, count: &mut usize) -> Result<Value, HHError> {
    if depth > MAX_CBOR_DEPTH {
        return Err(fail("decode_cbor", "CBOR value depth exceeds limit"));
    }
    *count += 1;
    if *count > MAX_CBOR_ITEMS {
        return Err(fail("decode_cbor", "CBOR value count exceeds limit"));
    }
    match value {
        CborValue::Null => Ok(Value::Null),
        CborValue::Undefined => Ok(marker("undefined", &[])),
        CborValue::Bool(b) => Ok(Value::Bool(*b)),
        CborValue::Integer { decimal, big_int } => {
            if *big_int {
                return Ok(marker(
                    "bigint",
                    &[("value", Value::String(decimal.clone()))],
                ));
            }
            // Core CBOR major 0/1 can carry integers larger than a JavaScript
            // Number, which cbor-x decodes as BigInt; tag them without loss.
            if let Ok(value) = decimal.parse::<i64>() {
                if value.unsigned_abs() <= MAX_SAFE_INTEGER {
                    return Ok(Value::Number(Number::from(value)));
                }
            } else if let Ok(value) = decimal.parse::<u64>() {
                if value <= MAX_SAFE_INTEGER {
                    return Ok(Value::Number(Number::from(value)));
                }
            }
            Ok(marker(
                "bigint",
                &[("value", Value::String(decimal.clone()))],
            ))
        }
        CborValue::Float64(bits) => {
            let float = f64::from_bits(*bits);
            if !float.is_finite() || (*bits == (-0.0f64).to_bits()) {
                return Ok(marker(
                    "float64",
                    &[("bits", Value::String(format!("{bits:016x}")))],
                ));
            }
            let number = Number::from_f64(float)
                .ok_or_else(|| fail("decode_cbor", "Invalid finite CBOR float"))?;
            Ok(Value::Number(number))
        }
        CborValue::String(s) => Ok(Value::String(s.clone())),
        CborValue::Bytes { data, typed_uint8 } => {
            let mut fields = vec![("base64", Value::String(BASE64.encode(data)))];
            if *typed_uint8 {
                fields.push(("typed", Value::String("uint8".into())));
            }
            Ok(marker("bytes", &fields))
        }
        CborValue::Array(items) => {
            let mut output = Vec::with_capacity(items.len());
            for item in items {
                output.push(to_json_at(item, depth + 1, count)?);
            }
            Ok(Value::Array(output))
        }
        CborValue::Object(entries) => {
            let mut output = Map::new();
            for (key, val) in entries {
                if output.contains_key(key) {
                    return Err(fail("decode_cbor", "Duplicate CBOR map key"));
                }
                output.insert(key.clone(), to_json_at(val, depth + 1, count)?);
            }
            // A source object containing a marker-shaped key is ambiguous with
            // the explicit typed JSON bridge convention: reject, do not modify.
            if output.contains_key("$hh_type") {
                return Err(fail(
                    "decode_cbor",
                    "Object conflicts with typed CBOR JSON marker",
                ));
            }
            Ok(Value::Object(output))
        }
    }
}

pub fn to_json(value: &CborValue) -> Result<Value, HHError> {
    to_json_at(value, 0, &mut 0)
}

struct Encoder {
    bytes: Vec<u8>,
    count: usize,
}

impl Encoder {
    fn new() -> Self {
        Self {
            bytes: Vec::new(),
            count: 0,
        }
    }
    fn put(&mut self, data: &[u8]) -> Result<(), HHError> {
        if self
            .bytes
            .len()
            .checked_add(data.len())
            .is_none_or(|n| n > MAX_CBOR_BYTES)
        {
            return Err(fail("encode_cbor", "CBOR payload exceeds 16 MiB"));
        }
        self.bytes.extend_from_slice(data);
        Ok(())
    }
    fn byte(&mut self, byte: u8) -> Result<(), HHError> {
        self.put(&[byte])
    }
    fn head(&mut self, major: u8, n: u64, force_u64: bool) -> Result<(), HHError> {
        if force_u64 {
            self.byte(major << 5 | 27)?;
            return self.put(&n.to_be_bytes());
        }
        match n {
            0..=23 => self.byte((major << 5) | n as u8),
            24..=255 => self.put(&[(major << 5) | 24, n as u8]),
            256..=65_535 => {
                self.byte((major << 5) | 25)?;
                self.put(&(n as u16).to_be_bytes())
            }
            65_536..=4_294_967_295 => {
                self.byte((major << 5) | 26)?;
                self.put(&(n as u32).to_be_bytes())
            }
            _ => {
                self.byte((major << 5) | 27)?;
                self.put(&n.to_be_bytes())
            }
        }
    }
    fn blob(&mut self, major: u8, data: &[u8]) -> Result<(), HHError> {
        self.head(major, data.len() as u64, false)?;
        self.put(data)
    }
    fn value(&mut self, v: &CborValue, depth: usize) -> Result<(), HHError> {
        if depth > MAX_CBOR_DEPTH {
            return Err(fail("encode_cbor", "CBOR value depth exceeds limit"));
        }
        self.count += 1;
        if self.count > MAX_CBOR_ITEMS {
            return Err(fail("encode_cbor", "CBOR value count exceeds limit"));
        }
        match v {
            CborValue::Null => self.byte(0xf6),
            CborValue::Undefined => self.byte(0xf7),
            CborValue::Bool(b) => self.byte(if *b { 0xf5 } else { 0xf4 }),
            CborValue::Float64(bits) => {
                self.byte(0xfb)?;
                self.put(&bits.to_be_bytes())
            }
            CborValue::String(s) => self.blob(3, s.as_bytes()),
            CborValue::Bytes { data, typed_uint8 } => {
                if *typed_uint8 {
                    self.head(6, 64, false)?;
                }
                self.blob(2, data)
            }
            CborValue::Array(items) => {
                self.head(4, items.len() as u64, false)?;
                for item in items {
                    self.value(item, depth + 1)?;
                }
                Ok(())
            }
            CborValue::Object(entries) => {
                // cbor-x default maps use a 16-bit count for objects, even if
                // fewer than 24 entries; nlohmann uses shortest CBOR length.
                // Both decoders accept the compact map header chosen here.
                let mut seen = HashSet::with_capacity(entries.len().min(1024));
                for (key, _) in entries {
                    if !seen.insert(key) {
                        return Err(fail("encode_cbor", "Duplicate object map key"));
                    }
                }
                self.head(5, entries.len() as u64, false)?;
                for (key, item) in entries {
                    self.count += 1; // Text keys are also CBOR data items.
                    if self.count > MAX_CBOR_ITEMS {
                        return Err(fail("encode_cbor", "CBOR item count exceeds limit"));
                    }
                    self.blob(3, key.as_bytes())?;
                    self.value(item, depth + 1)?;
                }
                Ok(())
            }
            CborValue::Integer { decimal, big_int } => self.integer(decimal, *big_int),
        }
    }
    fn integer(&mut self, decimal: &str, big_int: bool) -> Result<(), HHError> {
        if !validate_decimal(decimal) {
            return Err(fail("encode_cbor", "Malformed integer decimal"));
        }
        let negative = decimal.starts_with('-');
        let magnitude = decimal.strip_prefix('-').unwrap_or(decimal);
        if !big_int
            && magnitude
                .parse::<u64>()
                .map_or(true, |n| n > MAX_SAFE_INTEGER)
        {
            return Err(fail(
                "encode_cbor",
                "Unsafe JSON integer; use tagged BigInt",
            ));
        }
        let positive = if negative {
            decimal_decrement(magnitude)?
        } else {
            magnitude.to_owned()
        };
        if let Ok(n) = positive.parse::<u64>() {
            if !big_int && n > u64::from(u32::MAX) {
                // cbor-x encodes JS Number integers outside the 32-bit CBOR
                // integer range as binary64. Otherwise its own decoder would
                // change an ordinary Number into a BigInt on an ai=27 read.
                let float = decimal
                    .parse::<f64>()
                    .map_err(|_| fail("encode_cbor", "Invalid safe JS Number"))?;
                self.byte(0xfb)?;
                return self.put(&float.to_bits().to_be_bytes());
            }
            // cbor-x emits a negative bignum (tag 3) at -2^64, even though
            // RFC 8949 major type 1 could encode it with uint64(-1 - n).
            if !negative || magnitude.parse::<u64>().is_ok() {
                return self.head(if negative { 1 } else { 0 }, n, big_int);
            }
        }
        let bytes = decimal_to_be_bytes(&positive)?;
        self.head(6, if negative { 3 } else { 2 }, false)?;
        self.blob(2, &bytes)
    }
}

fn decimal_decrement(value: &str) -> Result<String, HHError> {
    if value == "0" || !validate_decimal(value) || value.starts_with('-') {
        return Err(fail(
            "encode_cbor",
            "Invalid CBOR negative integer magnitude",
        ));
    }
    let mut number = value.as_bytes().to_vec();
    let mut index = number.len();
    loop {
        index -= 1;
        if number[index] > b'0' {
            number[index] -= 1;
            break;
        }
        number[index] = b'9';
    }
    let first = number
        .iter()
        .position(|b| *b != b'0')
        .unwrap_or(number.len() - 1);
    String::from_utf8(number[first..].to_vec())
        .map_err(|_| fail("encode_cbor", "Invalid decimal integer"))
}

fn decimal_to_be_bytes(digits: &str) -> Result<Vec<u8>, HHError> {
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(fail("encode_cbor", "Invalid BigInt decimal digits"));
    }
    let mut little = vec![0u8];
    for digit in digits.bytes() {
        let mut carry = u32::from(digit - b'0');
        for byte in &mut little {
            let next = u32::from(*byte) * 10 + carry;
            *byte = next as u8;
            carry = next >> 8;
        }
        while carry > 0 {
            little.push(carry as u8);
            carry >>= 8;
        }
        if little.len() > MAX_BIGNUM_BYTES {
            return Err(fail("encode_cbor", "BigInt exceeds magnitude limit"));
        }
    }
    little.reverse();
    Ok(little)
}

fn be_bytes_decimal(bytes: &[u8]) -> Result<String, HHError> {
    if bytes.len() > MAX_BIGNUM_BYTES || bytes.is_empty() || bytes[0] == 0 {
        return Err(fail(
            "decode_cbor",
            "Noncanonical or excessive CBOR BigInt bytes",
        ));
    }
    let mut digits = vec![0u8];
    for byte in bytes {
        let mut carry = u32::from(*byte);
        for digit in &mut digits {
            let next = u32::from(*digit) * 256 + carry;
            *digit = (next % 10) as u8;
            carry = next / 10;
        }
        while carry != 0 {
            digits.push((carry % 10) as u8);
            carry /= 10;
        }
    }
    let mut result = String::with_capacity(digits.len());
    for digit in digits.iter().rev() {
        result.push((digit + b'0') as char);
    }
    Ok(result)
}

fn decimal_increment(value: &str) -> String {
    let mut bytes = value.as_bytes().to_vec();
    let mut carry = true;
    for index in (0..bytes.len()).rev() {
        if !carry {
            break;
        }
        if bytes[index] == b'9' {
            bytes[index] = b'0';
        } else {
            bytes[index] += 1;
            carry = false;
        }
    }
    if carry {
        bytes.insert(0, b'1');
    }
    String::from_utf8(bytes).expect("decimal ASCII")
}

pub fn encode_value(value: &CborValue) -> Result<Vec<u8>, HHError> {
    let mut writer = Encoder::new();
    writer.value(value, 0)?;
    Ok(writer.bytes)
}

pub fn encode(value: &Value) -> Result<Vec<u8>, HHError> {
    encode_value(&from_json(value)?)
}

struct Decoder<'a> {
    bytes: &'a [u8],
    cursor: usize,
    count: usize,
}

impl<'a> Decoder<'a> {
    fn new(bytes: &'a [u8]) -> Result<Self, HHError> {
        if bytes.is_empty() || bytes.len() > MAX_CBOR_BYTES {
            return Err(fail("decode_cbor", "Empty or oversized Native CBOR packet"));
        }
        Ok(Self {
            bytes,
            cursor: 0,
            count: 0,
        })
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], HHError> {
        let end = self
            .cursor
            .checked_add(length)
            .ok_or_else(|| fail("decode_cbor", "CBOR offset overflow"))?;
        if end > self.bytes.len() {
            return Err(fail("decode_cbor", "Truncated Native CBOR packet"));
        }
        let item = &self.bytes[self.cursor..end];
        self.cursor = end;
        Ok(item)
    }

    fn byte(&mut self) -> Result<u8, HHError> {
        Ok(self.take(1)?[0])
    }

    fn argument(&mut self, ai: u8) -> Result<u64, HHError> {
        match ai {
            0..=23 => Ok(u64::from(ai)),
            24 => Ok(u64::from(self.byte()?)),
            25 => Ok(u64::from(u16::from_be_bytes(
                self.take(2)?.try_into().expect("two bytes"),
            ))),
            26 => Ok(u64::from(u32::from_be_bytes(
                self.take(4)?.try_into().expect("four bytes"),
            ))),
            27 => Ok(u64::from_be_bytes(
                self.take(8)?.try_into().expect("eight bytes"),
            )),
            _ => Err(fail(
                "decode_cbor",
                "Unsupported additional information or indefinite CBOR item",
            )),
        }
    }

    fn bounded_length(&mut self, ai: u8) -> Result<usize, HHError> {
        let length = self.argument(ai)?;
        let size = usize::try_from(length)
            .map_err(|_| fail("decode_cbor", "CBOR size exceeds address space"))?;
        if size > MAX_CBOR_BYTES {
            return Err(fail("decode_cbor", "CBOR field exceeds 16 MiB"));
        }
        Ok(size)
    }

    fn positive_or_negative(&mut self, ai: u8, negative: bool) -> Result<CborValue, HHError> {
        let argument = self.argument(ai)?;
        let decimal = if negative {
            format!("-{}", decimal_increment(&argument.to_string()))
        } else {
            argument.to_string()
        };
        Ok(CborValue::Integer {
            decimal,
            big_int: ai == 27 || argument > MAX_SAFE_INTEGER,
        })
    }

    fn text(&mut self, ai: u8) -> Result<String, HHError> {
        let len = self.bounded_length(ai)?;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes)
            .map(ToOwned::to_owned)
            .map_err(|_| fail("decode_cbor", "Invalid UTF-8 CBOR text"))
    }

    fn value(&mut self, depth: usize) -> Result<CborValue, HHError> {
        if depth > MAX_CBOR_DEPTH {
            return Err(fail("decode_cbor", "CBOR depth exceeds limit"));
        }
        self.count += 1;
        if self.count > MAX_CBOR_ITEMS {
            return Err(fail("decode_cbor", "CBOR item count exceeds limit"));
        }
        let initial = self.byte()?;
        let major = initial >> 5;
        let ai = initial & 0x1f;
        match major {
            0 => self.positive_or_negative(ai, false),
            1 => self.positive_or_negative(ai, true),
            2 => {
                let len = self.bounded_length(ai)?;
                Ok(CborValue::Bytes {
                    data: self.take(len)?.to_vec(),
                    typed_uint8: false,
                })
            }
            3 => Ok(CborValue::String(self.text(ai)?)),
            4 => {
                let len = self.bounded_length(ai)?;
                if len > MAX_CBOR_ITEMS || len > self.bytes.len().saturating_sub(self.cursor) {
                    return Err(fail(
                        "decode_cbor",
                        "CBOR array length exceeds available input",
                    ));
                }
                let mut items = Vec::with_capacity(len);
                for _ in 0..len {
                    items.push(self.value(depth + 1)?);
                }
                Ok(CborValue::Array(items))
            }
            5 => {
                let len = self.bounded_length(ai)?;
                if len > MAX_CBOR_ITEMS || len > self.bytes.len().saturating_sub(self.cursor) / 2 {
                    return Err(fail(
                        "decode_cbor",
                        "CBOR map length exceeds available input",
                    ));
                }
                let mut entries = Vec::with_capacity(len);
                let mut seen = HashSet::with_capacity(len.min(1024));
                for _ in 0..len {
                    let key = self.value(depth + 1)?;
                    let CborValue::String(key) = key else {
                        return Err(fail("decode_cbor", "CBOR map key must be UTF-8 text"));
                    };
                    if !seen.insert(key.clone()) {
                        return Err(fail("decode_cbor", "Duplicate CBOR map key"));
                    }
                    let value = self.value(depth + 1)?;
                    entries.push((key, value));
                }
                Ok(CborValue::Object(entries))
            }
            6 => self.tagged(ai, depth),
            7 => self.simple(ai),
            _ => Err(fail("decode_cbor", "Unknown CBOR major type")),
        }
    }

    fn tagged(&mut self, ai: u8, depth: usize) -> Result<CborValue, HHError> {
        let tag = self.argument(ai)?;
        match tag {
            // RFC 8949 positive and negative bignum tags, both produced by
            // cbor-x for BigInt magnitudes beyond uint64.
            2 | 3 => {
                let initial = self.byte()?;
                if initial >> 5 != 2 {
                    return Err(fail("decode_cbor", "CBOR bignum must contain byte string"));
                }
                let length = self.bounded_length(initial & 31)?;
                if length > MAX_BIGNUM_BYTES {
                    return Err(fail("decode_cbor", "CBOR bignum exceeds magnitude limit"));
                }
                let digits = be_bytes_decimal(self.take(length)?)?;
                let signed = if tag == 3 {
                    format!("-{}", decimal_increment(&digits))
                } else {
                    digits
                };
                Ok(CborValue::Integer {
                    decimal: signed,
                    big_int: true,
                })
            }
            // cbor-x encodes Uint8Array as tag 64 + major 2 byte string.
            // Buffer is untagged and retains its own explicit marker.
            64 => {
                let initial = self.byte()?;
                if initial >> 5 != 2 {
                    return Err(fail(
                        "decode_cbor",
                        "CBOR Uint8Array tag requires byte string",
                    ));
                }
                let length = self.bounded_length(initial & 31)?;
                Ok(CborValue::Bytes {
                    data: self.take(length)?.to_vec(),
                    typed_uint8: true,
                })
            }
            // RFC 8949 self-described CBOR envelope. It carries no additional
            // application semantics and can be removed without data loss.
            55_799 => self.value(depth + 1),
            other => Err(fail(
                "decode_cbor",
                format!("Unsupported Native CBOR semantic tag {other}"),
            )),
        }
    }

    fn simple(&mut self, ai: u8) -> Result<CborValue, HHError> {
        match ai {
            20 => Ok(CborValue::Bool(false)),
            21 => Ok(CborValue::Bool(true)),
            22 => Ok(CborValue::Null),
            23 => Ok(CborValue::Undefined),
            25 => {
                let value = u16::from_be_bytes(self.take(2)?.try_into().expect("half float"));
                Ok(CborValue::Float64(half_to_double_bits(value)))
            }
            26 => {
                let bits = u32::from_be_bytes(self.take(4)?.try_into().expect("float32"));
                Ok(CborValue::Float64((f32::from_bits(bits) as f64).to_bits()))
            }
            27 => Ok(CborValue::Float64(u64::from_be_bytes(
                self.take(8)?.try_into().expect("float64"),
            ))),
            _ => Err(fail(
                "decode_cbor",
                "Unsupported CBOR simple value, break marker, or reserved float",
            )),
        }
    }
}

fn half_to_double_bits(half: u16) -> u64 {
    let sign = (u64::from(half) & 0x8000) << 48;
    let exp = (half >> 10) & 31;
    let mantissa = u64::from(half & 0x3ff);
    if exp == 31 {
        return sign | 0x7ff0_0000_0000_0000 | (mantissa << 42);
    }
    if exp == 0 {
        if mantissa == 0 {
            return sign;
        }
        // Normalize f16 subnormal to binary64 exact mantissa.
        let most_significant = 63 - mantissa.leading_zeros() as u64;
        let exponent = 1023u64 - 24 + most_significant;
        let fraction = (mantissa << (52 - most_significant)) & 0x000f_ffff_ffff_ffff;
        return sign | (exponent << 52) | fraction;
    }
    let exponent = u64::from(exp) + 1023 - 15;
    sign | (exponent << 52) | (mantissa << 42)
}

pub fn decode_value(bytes: &[u8]) -> Result<CborValue, HHError> {
    let mut reader = Decoder::new(bytes)?;
    let value = reader.value(0)?;
    if reader.cursor != bytes.len() {
        return Err(fail("decode_cbor", "Trailing bytes after Native CBOR item"));
    }
    Ok(value)
}

pub fn decode(bytes: &[u8]) -> Result<Value, HHError> {
    to_json(&decode_value(bytes)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::{Path, PathBuf};

    fn unhex(text: &str) -> Vec<u8> {
        let hex = text.as_bytes();
        assert_eq!(hex.len() % 2, 0);
        hex.chunks_exact(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    #[test]
    fn static_node_cbor_x_uint64_native_bigints_are_exact_and_round_trip() {
        // Fixtures obtained from the original installed cbor-x default encode.
        let positive = unhex("1bffffffffffffffff");
        let negative = unhex("3b0000000000000000");
        let wide = unhex("c24b0100000000000000000000"); // 2^80
        let wide_negative = unhex("c34affffffffffffffffffff"); // -2^80
        for (wire, expected) in [
            (&positive, "18446744073709551615"),
            (&negative, "-1"),
            (&wide, "1208925819614629174706176"),
            (&wide_negative, "-1208925819614629174706176"),
        ] {
            assert_eq!(
                decode(wire).unwrap(),
                json!({"$hh_type":"bigint","value":expected})
            );
            let encoded = encode(&json!({"$hh_type":"bigint","value":expected})).unwrap();
            assert_eq!(
                &encoded, wire,
                "cbor-x BigInt bytes must round-trip exactly"
            );
        }
        assert_eq!(
            encode(&json!({"$hh_type":"bigint","value":"1"})).unwrap(),
            unhex("1b0000000000000001")
        );
        assert_eq!(
            decode(&unhex("1b0000000000000001")).unwrap(),
            json!({"$hh_type":"bigint","value":"1"})
        );
        for (number, wire) in [
            ("18446744073709551616", "c249010000000000000000"),
            ("-18446744073709551616", "c348ffffffffffffffff"),
            ("-18446744073709551615", "3bfffffffffffffffe"),
        ] {
            let typed = json!({"$hh_type":"bigint","value":number});
            assert_eq!(decode(&unhex(wire)).unwrap(), typed);
            assert_eq!(encode(&typed).unwrap(), unhex(wire));
        }
    }

    #[test]
    fn original_node_cbor_x_object_array_and_utf8_fixture() {
        // Original cbor-x default output for:
        // [1n, 2, { turn_id: 1n, name: "xin chào" }]
        let js = unhex(
            "831b000000000000000102b90002677475726e5f69641b0000000000000001\
             646e616d656978696e206368c3a06f",
        );
        let decoded = decode(&js).unwrap();
        assert_eq!(
            decoded,
            json!([
                {"$hh_type":"bigint","value":"1"},
                2,
                {"turn_id":{"$hh_type":"bigint","value":"1"}, "name":"xin chào"}
            ])
        );
        let rust = encode(&decoded).unwrap();
        assert_eq!(decode(&rust).unwrap(), decoded);
        // cbor-x defaults to two-byte map counts even for tiny objects; the
        // Rust serializer writes valid compact CBOR maps.
        assert!(rust.len() < js.len());
    }

    #[test]
    fn cbor_x_typed_uint8_and_node_buffer_preserve_binary_type_and_bytes() {
        let typed = unhex("d8404300ff80");
        let raw = unhex("4300ff80");
        assert_eq!(
            decode(&typed).unwrap(),
            json!({"$hh_type":"bytes","base64":"AP+A","typed":"uint8"})
        );
        assert_eq!(
            decode(&raw).unwrap(),
            json!({"$hh_type":"bytes","base64":"AP+A"})
        );
        assert_eq!(encode(&decode(&typed).unwrap()).unwrap(), typed);
        assert_eq!(encode(&decode(&raw).unwrap()).unwrap(), raw);
        assert!(encode(&json!({"$hh_type":"bytes","base64":"AA==","typed":"uint16"})).is_err());
    }

    #[test]
    fn native_nlohmann_compact_cbor_data_remains_json_safe() {
        let native_event = unhex("870118186b73657373696f6e735f76320269746f6f6c5f63616c6c8080");
        // A realistic seven-element EventPort layout, assembled with compact
        // native CBOR headers. This demonstrates map/array interoperability.
        let decoded = decode(&native_event).unwrap();
        assert_eq!(
            decoded,
            json!([1, 24, "sessions_v2", 2, "tool_call", [], []])
        );
        let value = json!({
            "event":"request_start",
            "sequence":42,
            "data":{"owner":"Hải Dương", "frames":[true, null, -2, 1.5]}
        });
        assert_eq!(decode(&encode(&value).unwrap()).unwrap(), value);
    }

    #[test]
    fn cbor_x_integer_number_boundary_preserves_js_number_vs_bigint() {
        // Original cbor-x default: ordinary Numbers above signed/unsigned
        // 32-bit CBOR range become binary64; BigInt stays CBOR ai=27.
        for (number, wire) in [
            (json!(4_294_967_295u64), "1affffffff"),
            (json!(4_294_967_296u64), "fb41f0000000000000"),
            (json!(-4_294_967_296i64), "3affffffff"),
            (json!(100_000_000u64), "1a05f5e100"),
        ] {
            assert_eq!(encode(&number).unwrap(), unhex(wire));
            let value = decode(&unhex(wire)).unwrap();
            assert!(value.is_number(), "must stay JS Number: {wire}");
            assert_eq!(value.as_f64(), number.as_f64());
        }
        assert_eq!(
            encode(&json!({"$hh_type":"bigint","value":"4294967296"})).unwrap(),
            unhex("1b0000000100000000")
        );
    }

    #[test]
    fn rejects_truncated_oversized_depth_unknown_tag_and_duplicate_keys() {
        for bad in [
            vec![],
            unhex("43ff"),
            unhex("5a01000001"),     // 16 MiB + 1 byte length
            unhex("bf616101ff"),     // indefinite map, not supported
            unhex("d90103a1616101"), // cbor-x Map tag 259; preserves original, fail closed
            unhex("a2616101616102"), // duplicate text key
            unhex("a10102"),         // nontext map key
            unhex("6300ff80"),       // malformed UTF-8
            unhex("01ff"),           // additional trailing CBOR item
            unhex("d84001"),         // typed bytes tag requires byte string
            unhex("c24100"),         // bignum leading zero
            unhex("f8ff"),           // unsupported simple value
        ] {
            assert!(decode(&bad).is_err(), "invalid CBOR was accepted: {bad:x?}");
        }
        let mut deep = vec![0x81; MAX_CBOR_DEPTH + 2];
        deep.push(0xf6);
        assert!(decode(&deep).is_err());
        let encoded =
            encode(&json!({"$hh_type":"bytes","base64":BASE64.encode(vec![0u8; MAX_CBOR_BYTES])}));
        assert!(
            encoded.is_err(),
            "CBOR encoding must fail over the frame ceiling"
        );
    }

    #[test]
    fn rejects_unsafe_json_integer_and_malformed_typed_markers() {
        let unsafe_integer: Value = serde_json::from_str("9007199254740993").unwrap();
        assert!(encode(&unsafe_integer).is_err());
        for value in [
            json!({"$hh_type":"bigint","value":"01"}),
            json!({"$hh_type":"bigint","value":"-0"}),
            json!({"$hh_type":"bigint","value":"1.5"}),
            json!({"$hh_type":"bytes","base64":"AA"}),
            json!({"$hh_type":"bytes","base64":"!!!"}),
            json!({"$hh_type":"regexp","source":"x"}),
        ] {
            assert!(
                encode(&value).is_err(),
                "malformed marker must fail closed: {value}"
            );
        }
    }

    #[test]
    fn ieee754_float16_float32_float64_and_undefined_have_explicit_forms() {
        assert_eq!(decode(&unhex("f93c00")).unwrap(), json!(1.0)); // f16 1.0
        assert_eq!(decode(&unhex("f90001")).unwrap(), json!(2f64.powi(-24)));
        assert_eq!(decode(&unhex("fa3f800000")).unwrap(), json!(1.0)); // f32
        assert_eq!(decode(&unhex("fb3ff8000000000000")).unwrap(), json!(1.5));
        assert_eq!(
            decode(&unhex("f7")).unwrap(),
            json!({"$hh_type":"undefined"})
        );
        let neg_zero = json!({"$hh_type":"float64","bits":"8000000000000000"});
        let nan = json!({"$hh_type":"float64","bits":"7ff8000000000000"});
        assert_eq!(decode(&encode(&neg_zero).unwrap()).unwrap(), neg_zero);
        assert_eq!(decode(&encode(&nan).unwrap()).unwrap(), nan);
    }

    fn cbor_x_package() -> Option<PathBuf> {
        // The checked-out TS original is a sibling worktree. This is an
        // optional independent cross-runtime check, not a build dependency.
        let current = Path::new(env!("CARGO_MANIFEST_DIR"));
        let worktrees = current
            .ancestors()
            .find(|ancestor| ancestor.file_name().is_some_and(|name| name == "worktrees"))?;
        let package =
            worktrees.join("root-g2-dependencies-c006/lib/session-runtime-v2/node_modules/cbor-x");
        package.join("package.json").exists().then_some(package)
    }

    #[test]
    fn actual_original_cbor_x_cross_runtime_bytes_decode_both_directions() {
        let Some(package) = cbor_x_package() else {
            eprintln!("Original cbor-x worktree absent; static cross-runtime vectors still run");
            return;
        };
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            eprintln!("Node unavailable; static vectors still run");
            return;
        }
        let js_encoded = std::process::Command::new("node")
            .arg("-e")
            .arg("const c=require(process.argv[1]); process.stdout.write(c.encode([1n,18446744073709551615n,{message:'Xin chào',bytes:new Uint8Array([0,255])}]).toString('hex'))")
            .arg(&package)
            .output()
            .unwrap();
        assert!(
            js_encoded.status.success(),
            "{:?}",
            String::from_utf8_lossy(&js_encoded.stderr)
        );
        let hex = String::from_utf8(js_encoded.stdout).unwrap();
        let rust_decoded = decode(&unhex(hex.trim())).unwrap();
        assert_eq!(rust_decoded[0], json!({"$hh_type":"bigint","value":"1"}));
        assert_eq!(
            rust_decoded[1],
            json!({"$hh_type":"bigint","value":"18446744073709551615"})
        );
        assert_eq!(
            rust_decoded[2]["bytes"],
            json!({"$hh_type":"bytes","base64":"AP8=","typed":"uint8"})
        );
        let rust_hex: String = encode(&rust_decoded)
            .unwrap()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let js_decoded = std::process::Command::new("node")
            .arg("-e")
            .arg("const c=require(process.argv[1]); const x=c.decode(Buffer.from(process.argv[2],'hex')); if (typeof x[0]!=='bigint' || x[0]!==1n || x[1]!==18446744073709551615n || x[2].message!=='Xin chào' || !(x[2].bytes instanceof Uint8Array) || x[2].bytes[1]!==255) process.exit(7)")
            .arg(&package)
            .arg(rust_hex)
            .output()
            .unwrap();
        assert!(
            js_decoded.status.success(),
            "Node failed to decode Rust CBOR: {:?}",
            String::from_utf8_lossy(&js_decoded.stderr)
        );
    }
}
