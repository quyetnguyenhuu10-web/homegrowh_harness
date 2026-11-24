//! Conversation-owned image bytes; no client-supplied filesystem path.
use crate::{sha256::hex_sha256, HHError, JsonValue};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::{self, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

pub const MAX_IMAGE_COUNT: usize = 10;
pub const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_SEND_IMAGE_BYTES: usize = 50 * 1024 * 1024;
const FORMATS: [(&str, &str); 4] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageAttachment {
    pub id: String,
    pub mime: String,
    pub size: u64,
}

impl ImageAttachment {
    pub fn to_json(&self) -> Value {
        json!({"id":self.id,"mime":self.mime,"size":self.size})
    }

    pub fn asset_url(&self) -> Result<String, HHError> {
        let extension = extension_for(&self.mime)
            .filter(|_| valid_id(&self.id))
            .ok_or_else(|| invalid("validate_images", "Tham chiếu ảnh không hợp lệ."))?;
        Ok(format!("hhasset:{}.{}", self.id, extension))
    }
}

fn invalid(operation: &str, message: &str) -> HHError {
    HHError::new("chat_workspace", operation, "validation_error", message)
}

fn io_error(operation: &str, api: &str, path: &Path, error: io::Error) -> HHError {
    let mut result = HHError::new(
        "chat_workspace",
        operation,
        "system_error",
        error.to_string(),
    );
    let mut fields = BTreeMap::from([
        ("api".to_owned(), JsonValue::String(api.to_owned())),
        (
            "path".to_owned(),
            JsonValue::String(path.to_string_lossy().into_owned()),
        ),
        ("category".to_owned(), JsonValue::String("system".into())),
        (
            "kind".to_owned(),
            JsonValue::String(format!("{:?}", error.kind())),
        ),
    ]);
    if let Some(code) = error.raw_os_error() {
        fields.insert("code".into(), JsonValue::integer(i64::from(code)));
    }
    result.data.push(JsonValue::Object(fields));
    result
}

fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn extension_for(mime: &str) -> Option<&'static str> {
    FORMATS.iter().find(|(_, m)| *m == mime).map(|(e, _)| *e)
}

pub fn inspect_image_mime(bytes: &[u8]) -> Result<&'static str, HHError> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("image/jpeg")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Ok("image/webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Ok("image/gif")
    } else {
        Err(invalid(
            "validate_images",
            "Ảnh phải có định dạng PNG, JPG, WEBP hoặc GIF hợp lệ.",
        ))
    }
}

fn linked(meta: &Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points are not conversation-owned files.
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

fn owned_dir(directory: &Path, create: bool, operation: &str) -> Result<PathBuf, HHError> {
    let owner_meta = fs::symlink_metadata(directory)
        .map_err(|e| io_error(operation, "symlink_metadata", directory, e))?;
    if !owner_meta.is_dir() || linked(&owner_meta) {
        return Err(invalid(
            operation,
            "Conversation asset owner must be a real directory",
        ));
    }
    let assets = directory.join("assets");
    if create {
        match fs::create_dir(&assets) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(io_error(operation, "create_dir", &assets, e)),
        }
    }
    let meta = fs::symlink_metadata(&assets)
        .map_err(|e| io_error(operation, "symlink_metadata", &assets, e))?;
    if !meta.is_dir() || linked(&meta) {
        return Err(invalid(
            operation,
            "Conversation assets must be a real directory",
        ));
    }
    let owner = fs::canonicalize(directory)
        .map_err(|e| io_error(operation, "canonicalize", directory, e))?;
    let actual =
        fs::canonicalize(&assets).map_err(|e| io_error(operation, "canonicalize", &assets, e))?;
    if actual.parent() != Some(owner.as_path()) {
        return Err(invalid(
            operation,
            "Image asset directory escaped its conversation",
        ));
    }
    Ok(assets)
}

fn path_for(assets: &Path, id: &str, extension: &str) -> Result<PathBuf, HHError> {
    if !valid_id(id) || !FORMATS.iter().any(|(e, _)| *e == extension) {
        return Err(invalid("validate_images", "Tham chiếu ảnh không hợp lệ."));
    }
    Ok(assets.join(format!("{id}.{extension}")))
}

fn read_verified(path: &Path, image: &ImageAttachment) -> Result<Vec<u8>, HHError> {
    let op = "validate_images";
    let entry =
        fs::symlink_metadata(path).map_err(|e| io_error(op, "symlink_metadata", path, e))?;
    if !entry.is_file() || linked(&entry) || entry.len() != image.size {
        return Err(invalid(
            op,
            "Ảnh đã thay đổi hoặc không còn tồn tại. Vui lòng tải lại.",
        ));
    }
    if image.size == 0 || image.size > MAX_IMAGE_BYTES as u64 {
        return Err(invalid(op, "Ảnh vượt quá giới hạn 20 MiB mỗi ảnh."));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open the directory entry itself and prevent concurrent write/delete
        // while its verified bytes are being read.
        options.custom_flags(0x00200000).share_mode(1);
    }
    let file = options
        .open(path)
        .map_err(|e| io_error(op, "open", path, e))?;
    let opened = file
        .metadata()
        .map_err(|e| io_error(op, "metadata", path, e))?;
    if !opened.is_file() || linked(&opened) || opened.len() != image.size {
        return Err(invalid(
            op,
            "Ảnh đã thay đổi hoặc không còn tồn tại. Vui lòng tải lại.",
        ));
    }
    let mut bytes = Vec::with_capacity(image.size as usize);
    file.take(image.size + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| io_error(op, "read", path, e))?;
    if bytes.len() as u64 != image.size {
        return Err(invalid(
            op,
            "Ảnh đã thay đổi hoặc không còn tồn tại. Vui lòng tải lại.",
        ));
    }
    if hex_sha256(&bytes) != image.id {
        return Err(invalid(
            op,
            "Ảnh không còn khớp với mã SHA-256 đã tải. Vui lòng tải lại.",
        ));
    }
    if inspect_image_mime(&bytes)? != image.mime {
        return Err(invalid(op, "Nội dung ảnh không khớp định dạng đã tải."));
    }
    Ok(bytes)
}

/// HTTP has already bounded the raw octets. Validate again at the byte owner,
/// stage with exclusive creation, and publish the content-addressed filename.
pub fn upload_image(directory: &Path, bytes: &[u8]) -> Result<ImageAttachment, HHError> {
    let op = "store_attachment";
    if bytes.is_empty() {
        return Err(invalid(op, "Tệp đính kèm trống."));
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(invalid(op, "Ảnh vượt quá giới hạn 20 MiB mỗi ảnh."));
    }
    let mime = inspect_image_mime(bytes)?;
    let image = ImageAttachment {
        id: hex_sha256(bytes),
        mime: mime.into(),
        size: bytes.len() as u64,
    };
    let assets = owned_dir(directory, true, op)?;
    let target = path_for(
        &assets,
        &image.id,
        extension_for(mime).expect("classified MIME"),
    )?;
    let temp = assets.join(format!(".upload-{}", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)
        .map_err(|e| io_error(op, "create_new", &temp, e))?;
    let outcome = (|| {
        file.write_all(bytes)
            .map_err(|e| io_error(op, "write", &temp, e))?;
        file.sync_all()
            .map_err(|e| io_error(op, "sync_all", &temp, e))?;
        drop(file);
        // Another simultaneous upload can have already installed these bytes.
        match fs::rename(&temp, &target) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                read_verified(&target, &image).map(|_| ())
            }
            Err(e) => Err(io_error(op, "rename", &target, e)),
        }
    })();
    let cleanup = match fs::remove_file(&temp) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_error("cleanup_attachment", "remove_file", &temp, e)),
    };
    match (outcome, cleanup) {
        (Ok(()), Ok(())) => Ok(image),
        (Err(e), Ok(())) | (Ok(()), Err(e)) => Err(e),
        (Err(e), Err(cleanup)) => Err(HHError::with_cleanup(op, e, vec![cleanup])),
    }
}

/// Parse the external request without silently accepting null, unknown MIME,
/// nonintegral size, or a different attachment kind.
pub fn parse_send_images(raw: Option<&Value>) -> Result<Vec<ImageAttachment>, HHError> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let fail = || {
        HHError::root(
            "send",
            "validation_error",
            "Invalid conversation image attachment",
        )
    };
    let array = raw.as_array().filter(|a| a.len() <= 64).ok_or_else(fail)?;
    array
        .iter()
        .map(|item| {
            let id = item["id"]
                .as_str()
                .filter(|s| valid_id(s))
                .ok_or_else(fail)?;
            let mime = item["mime"]
                .as_str()
                .filter(|s| extension_for(s).is_some())
                .ok_or_else(fail)?;
            let size = item["size"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
                .ok_or_else(fail)?;
            if !item.is_object() || item.get("kind").is_some_and(|k| k != "image") {
                return Err(fail());
            }
            Ok(ImageAttachment {
                id: id.into(),
                mime: mime.into(),
                size,
            })
        })
        .collect()
}

pub fn check_send_images(directory: &Path, images: &[ImageAttachment]) -> Result<(), HHError> {
    let op = "validate_images";
    if images.len() > MAX_IMAGE_COUNT {
        return Err(invalid(op, "Mỗi lần chỉ được gửi tối đa 10 ảnh."));
    }
    if images.is_empty() {
        return Ok(());
    }
    let assets = owned_dir(directory, false, op)?;
    let mut total = 0u64;
    for image in images {
        if image.size == 0 {
            return Err(invalid(op, "Thông tin ảnh không hợp lệ."));
        }
        if image.size > MAX_IMAGE_BYTES as u64 {
            return Err(invalid(op, "Ảnh vượt quá giới hạn 20 MiB mỗi ảnh."));
        }
        total += image.size;
        if total > MAX_SEND_IMAGE_BYTES as u64 {
            return Err(invalid(
                op,
                "Tổng ảnh vượt quá giới hạn 50 MiB mỗi lần gửi.",
            ));
        }
        let extension = extension_for(&image.mime)
            .ok_or_else(|| invalid(op, "Tham chiếu ảnh không hợp lệ."))?;
        let file = path_for(&assets, &image.id, extension)?;
        read_verified(&file, image)?;
    }
    Ok(())
}

pub fn read_image(directory: &Path, id: &str) -> Result<(Vec<u8>, &'static str), HHError> {
    let op = "image_read";
    let missing = || {
        HHError::root(
            op,
            "not_found",
            "Image does not belong to this conversation",
        )
    };
    if !valid_id(id) {
        return Err(invalid(op, "Tham chiếu ảnh không hợp lệ."));
    }
    // A new conversation can have no assets directory yet.
    match fs::symlink_metadata(directory.join("assets")) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(missing()),
        Err(e) => {
            return Err(io_error(
                op,
                "symlink_metadata",
                &directory.join("assets"),
                e,
            ))
        }
        Ok(_) => (),
    }
    let assets = owned_dir(directory, false, op)?;
    for (extension, mime) in FORMATS {
        let path = path_for(&assets, id, extension)?;
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(io_error(op, "symlink_metadata", &path, e)),
        };
        if !meta.is_file() || linked(&meta) {
            continue;
        }
        let image = ImageAttachment {
            id: id.into(),
            mime: mime.into(),
            size: meta.len(),
        };
        return Ok((read_verified(&path, &image)?, mime));
    }
    Err(missing())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("hh-assets-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn image_bytes_are_owned_by_one_conversation_and_content_verified() {
        let a = Temp::new();
        let b = Temp::new();
        let bytes = b"\x89PNG\r\n\x1a\nfixture";
        let image = upload_image(&a.0, bytes).unwrap();
        assert_eq!(image.id, hex_sha256(bytes));
        assert_eq!(image.mime, "image/png");
        assert_eq!(upload_image(&a.0, bytes).unwrap(), image);
        assert_eq!(
            read_image(&a.0, &image.id).unwrap(),
            (bytes.to_vec(), "image/png")
        );
        assert_eq!(read_image(&b.0, &image.id).unwrap_err().r#type, "not_found");
        check_send_images(&a.0, std::slice::from_ref(&image)).unwrap();
        let path = a.0.join("assets").join(format!("{}.png", image.id));
        fs::write(path, b"\x89PNG\r\n\x1a\nchanged").unwrap();
        assert!(read_image(&a.0, &image.id).is_err());
        assert!(check_send_images(&a.0, &[image]).is_err());
    }

    #[test]
    fn metadata_and_limits_reject_invalid_inputs() {
        let dir = Temp::new();
        assert!(upload_image(&dir.0, b"").is_err());
        assert!(upload_image(&dir.0, b"not image").is_err());
        assert!(upload_image(&dir.0, &vec![0; MAX_IMAGE_BYTES + 1]).is_err());
        assert!(parse_send_images(Some(&Value::Null)).is_err());
        let image = upload_image(&dir.0, b"GIF89ahello").unwrap();
        assert_eq!(
            parse_send_images(Some(&json!([image.to_json()]))).unwrap(),
            vec![image.clone()]
        );
        assert!(
            parse_send_images(Some(&json!([{"id":"../foo","mime":"image/png","size":1}]))).is_err()
        );
        assert!(check_send_images(&dir.0, &vec![image; MAX_IMAGE_COUNT + 1]).is_err());
        assert!(read_image(&dir.0, "../foo").is_err());
    }
}
