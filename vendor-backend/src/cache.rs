use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};

pub struct Cache {
    db: Connection,
    key: aead::LessSafeKey,
}

fn key_bytes(path: &Path) -> Result<Vec<u8>, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    match fs::read(path) {
        Ok(key) => return Ok(key),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let mut key = vec![0; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| "random key generation failed")?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    file.write_all(&key)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(key)
}

fn aad(scope: &str, conversation: &str, turn: &str) -> Vec<u8> {
    serde_json::to_vec(&(scope, conversation, turn)).expect("string tuple")
}

pub fn scope(account: &str) -> String {
    format!("{:x}", Sha256::digest(account.as_bytes()))
}

impl Cache {
    pub fn open(path: &Path, key_path: &Path) -> Result<Self, String> {
        // Never silently generate a different key for existing encrypted data.
        if path.exists() && !key_path.exists() {
            return Err("Vendor cache key missing for existing database".into());
        }
        let key = zeroize::Zeroizing::new(key_bytes(key_path)?);
        let key =
            aead::UnboundKey::new(&aead::AES_256_GCM, &key).map_err(|_| "invalid cache key")?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let db = Connection::open(path).map_err(|e| e.to_string())?;
        db.busy_timeout(std::time::Duration::ZERO)
            .map_err(|e| e.to_string())?;
        db.execute_batch("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS turn_state (conversation TEXT PRIMARY KEY, scope TEXT NOT NULL, turn TEXT NOT NULL, token BLOB);").map_err(|e| e.to_string())?;
        Ok(Self {
            db,
            key: aead::LessSafeKey::new(key),
        })
    }
    pub fn begin(
        &mut self,
        scope: &str,
        conversation: &str,
        turn: &str,
    ) -> Result<Option<String>, String> {
        let old: Option<(String, String, Option<Vec<u8>>)> = self
            .db
            .query_row(
                "SELECT scope,turn,token FROM turn_state WHERE conversation=?1",
                [conversation],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((s, t, token)) = old {
            if s == scope && t == turn {
                return token
                    .map(|mut blob| {
                        if blob.len() < 28 {
                            return Err("invalid cache token".into());
                        }
                        let nonce = aead::Nonce::try_assume_unique_for_key(&blob[..12])
                            .map_err(|_| "invalid cache nonce")?;
                        let data = aad(scope, conversation, turn);
                        let plaintext = self
                            .key
                            .open_in_place(nonce, aead::Aad::from(data), &mut blob[12..])
                            .map_err(|_| "cache authentication failed")?;
                        String::from_utf8(plaintext.to_vec())
                            .map_err(|_| "invalid cache token text".into())
                    })
                    .transpose();
            }
        }
        self.db.execute("INSERT INTO turn_state VALUES (?1,?2,?3,NULL) ON CONFLICT(conversation) DO UPDATE SET scope=excluded.scope,turn=excluded.turn,token=NULL", params![conversation,scope,turn]).map_err(|e| e.to_string())?;
        Ok(None)
    }
    pub fn capture(
        &mut self,
        scope: &str,
        conversation: &str,
        turn: &str,
        token: &str,
    ) -> Result<(), String> {
        if token.is_empty()
            || token.len() > 65536
            || !token.bytes().all(|b| (32..=126).contains(&b))
        {
            return Err("invalid upstream routing token".into());
        }
        let mut nonce = [0u8; 12];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| "random nonce generation failed")?;
        let mut blob = token.as_bytes().to_vec();
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(aad(scope, conversation, turn)),
                &mut blob,
            )
            .map_err(|_| "cache encryption failed")?;
        let mut stored = nonce.to_vec();
        stored.extend(blob);
        self.db.execute("UPDATE turn_state SET token=?4 WHERE conversation=?1 AND scope=?2 AND turn=?3 AND token IS NULL", params![conversation,scope,turn,stored]).map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn durable_first_token_and_no_cross_account_reuse() {
        let dir = std::env::temp_dir().join(format!("hh-vendor-cache-{}", uuid::Uuid::new_v4()));
        let db = dir.join("vendor.sqlite");
        let key = dir.join("key");
        {
            let mut c = Cache::open(&db, &key).unwrap();
            assert_eq!(c.begin("a", "c", "loop").unwrap(), None);
            c.capture("a", "c", "loop", "first").unwrap();
            c.capture("a", "c", "loop", "second").unwrap();
        }
        {
            let mut c = Cache::open(&db, &key).unwrap();
            assert_eq!(c.begin("a", "c", "loop").unwrap().as_deref(), Some("first"));
            assert_eq!(c.begin("b", "c", "loop").unwrap(), None);
            assert_eq!(c.begin("a", "c", "loop").unwrap(), None);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
