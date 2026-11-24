//! Validate the real Rust Message Hub wire adapter at its public boundary.
//! These tests never impersonate a Native Session close or write Send receipts.

use hh_root_backend::native_ipc::{
    decode_prefixed_frame, encode_command, read_prefixed_frame, CommandFields, FrameKind,
    HubOperation, NativeHubProcess, MAX_FRAME_BYTES,
};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{duplex, AsyncWriteExt};

#[test]
fn outgoing_command_round_trips_with_exact_stable_big_endian_independent_u64() {
    let fields = CommandFields {
        address: "session.v1.commands".into(),
        reply_address: "session.v1.events".into(),
        payload: vec![0x82, 0x01, 0x02],
        ..CommandFields::default()
    };
    let encoded = encode_command(0x0102_0304_0506_0708, HubOperation::Send, &fields).unwrap();
    assert_eq!(
        u32::from_le_bytes(encoded[..4].try_into().unwrap()) as usize,
        encoded.len() - 4
    );
    assert_eq!(
        &encoded[8..16],
        &[8, 7, 6, 5, 4, 3, 2, 1],
        "request_id is LE uint64"
    );
    let decoded = decode_prefixed_frame(&encoded).unwrap();
    assert_eq!(decoded.kind, FrameKind::Command);
    assert_eq!(decoded.operation, HubOperation::Send);
    assert_eq!(decoded.request_id, 0x0102_0304_0506_0708);
    assert_eq!(decoded.address, fields.address);
    assert_eq!(decoded.reply_address, fields.reply_address);
    assert_eq!(decoded.payload, fields.payload);
    assert!(decoded.error.is_none());
}

#[tokio::test]
async fn async_binary_stdio_handles_fragmented_writes_and_clean_eof_without_native_proof() {
    let (mut sender, mut receiver) = duplex(512);
    let payload = encode_command(
        9,
        HubOperation::Receive,
        &CommandFields {
            handle: "read-handle".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let producer = tokio::spawn(async move {
        for chunk in payload.chunks(2) {
            sender.write_all(chunk).await.unwrap();
        }
        drop(sender);
    });
    let frame = read_prefixed_frame(&mut receiver).await.unwrap().unwrap();
    assert_eq!(frame.request_id, 9);
    assert_eq!(frame.operation, HubOperation::Receive);
    assert_eq!(read_prefixed_frame(&mut receiver).await.unwrap(), None);
    producer.await.unwrap();
}

#[tokio::test]
async fn truncated_header_and_body_are_protocol_errors_not_successful_close() {
    let (mut writer, mut reader) = duplex(32);
    writer.write_all(&[0x02, 0x00]).await.unwrap();
    drop(writer);
    assert_eq!(
        read_prefixed_frame(&mut reader).await.unwrap_err().r#type,
        "protocol_error"
    );

    let (mut writer, mut reader) = duplex(32);
    writer.write_all(&(12u32).to_le_bytes()).await.unwrap();
    writer.write_all(&[1, 2, 3]).await.unwrap();
    drop(writer);
    assert_eq!(
        read_prefixed_frame(&mut reader).await.unwrap_err().r#type,
        "protocol_error"
    );
}

#[test]
fn oversize_unsupported_opcode_and_identity_validation_fail_closed() {
    let bytes = (u32::try_from(MAX_FRAME_BYTES + 1).unwrap())
        .to_le_bytes()
        .to_vec();
    assert_eq!(
        decode_prefixed_frame(&bytes).unwrap_err().r#type,
        "protocol_error"
    );
    let mut encoded = encode_command(
        3,
        HubOperation::Send,
        &CommandFields {
            address: "a".into(),
            ..Default::default()
        },
    )
    .unwrap();
    encoded[6] = 255;
    assert_eq!(
        decode_prefixed_frame(&encoded).unwrap_err().r#type,
        "protocol_error"
    );
    assert_eq!(
        encode_command(
            0,
            HubOperation::Send,
            &CommandFields {
                address: "a".into(),
                ..Default::default()
            }
        )
        .unwrap_err()
        .r#type,
        "validation_error"
    );
}

#[tokio::test]
async fn nonexistent_native_hub_executable_never_reports_startup_success() {
    let missing = PathBuf::from(format!(
        "Z:\\hh-native-hub-no-binary-{}.exe",
        std::process::id()
    ));
    assert!(
        NativeHubProcess::spawn_ready(&missing, &[], Duration::from_millis(100))
            .await
            .is_err()
    );
}
