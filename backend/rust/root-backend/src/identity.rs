use crate::error::HHError;

/// Root and Catalog IDs follow /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.
fn valid_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=160).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|&byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Ord, PartialOrd)]
pub struct ConversationId(String);

impl ConversationId {
    pub fn parse(value: &str) -> Result<Self, HHError> {
        if !valid_id(value) {
            return Err(HHError::root(
                "conversation",
                "validation_error",
                "Invalid conversation ID",
            ));
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Ord, PartialOrd)]
pub struct SendId(String);

impl SendId {
    pub fn parse(value: &str) -> Result<Self, HHError> {
        if !valid_id(value) {
            return Err(HHError::root("send", "validation_error", "Invalid Send ID"));
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_ascii_id_contract() {
        assert!(ConversationId::parse("A").is_ok());
        assert!(ConversationId::parse(&format!("A{}", "_".repeat(159))).is_ok());
        for invalid in ["", "-abc", "_abc", "a.b", "é", "a/b", "a\\b", "a b", "a\0b"] {
            assert!(ConversationId::parse(invalid).is_err(), "{invalid:?}");
            assert!(SendId::parse(invalid).is_err(), "{invalid:?}");
        }
        assert!(SendId::parse(&"a".repeat(161)).is_err());
    }
}
