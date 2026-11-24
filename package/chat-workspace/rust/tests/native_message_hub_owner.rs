//! Opt-in physical test against the installed multicall Native executable.
//! Unique endpoints only; no production data or simulated receipts.
#![cfg(windows)]

use hh_chat_backend::dependencies::{
    message_hub_channel::HubClient, message_hub_wire::FrameKind,
    native_message_hub_owner::NativeMessageHubOwner,
};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path, time::Duration};

fn executable_hash(path: &Path) -> String {
    let mut file = File::open(path).expect("installed executable");
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        let n = file.read(&mut buffer).expect("read executable");
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    format!("{:x}", hash.finalize())
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "physical Native executable; set HH_NATIVE_EXECUTABLE"]
async fn installed_native_hub_owner_eof_join_and_isolation() {
    let executable = std::env::var_os("HH_NATIVE_EXECUTABLE").expect("HH_NATIVE_EXECUTABLE");
    let executable = Path::new(&executable)
        .canonicalize()
        .expect("installed executable");
    let hash = executable_hash(&executable);
    eprintln!(
        "installed executable={} sha256={hash}",
        executable.display()
    );

    let owner = NativeMessageHubOwner::start(&executable)
        .await
        .expect("actual ready");
    owner.check_ready().expect("ready");
    let second = NativeMessageHubOwner::start(&executable)
        .await
        .expect("second actual ready");
    second.check_ready().expect("second ready");
    assert_ne!(owner.endpoint(), second.endpoint());
    let endpoint = owner.endpoint().to_owned();
    let second_endpoint = second.endpoint().to_owned();
    eprintln!("actual private endpoints: {endpoint} {second_endpoint}");

    tokio::time::timeout(Duration::from_secs(20), async {
        let sender = HubClient::connect(&endpoint).await.expect("real sender");
        let receiver = HubClient::connect(&endpoint).await.expect("real receiver");
        let other = HubClient::connect(&second_endpoint)
            .await
            .expect("other real hub");
        let reply = "chat.owner.fixture.reply";
        let address = "chat.owner.fixture.destination";
        let reply_handle = sender
            .register(reply)
            .await
            .expect("real reply registration");
        let handle = receiver
            .register(address)
            .await
            .expect("real destination registration");
        // Independent registry: identical address must be legal on second server.
        let other_handle = other.register(address).await.expect("isolated registry");
        let bytes = [0, 1, 255, 0, 128];
        let id = sender
            .send(address, &bytes, Some(reply))
            .await
            .expect("real send result");
        let accepted = sender
            .receive(&reply_handle)
            .await
            .expect("real accepted receipt");
        assert_eq!(accepted.kind, FrameKind::Receipt);
        assert_eq!(accepted.status, "accepted");
        assert_eq!(accepted.message_id, id);
        let data = receiver.receive(&handle).await.expect("real message");
        assert_eq!(data.kind, FrameKind::Data);
        assert_eq!(data.message_id, id);
        assert_eq!(data.payload, bytes);
        let delivered = sender
            .receive(&reply_handle)
            .await
            .expect("real delivered receipt");
        assert_eq!(delivered.kind, FrameKind::Receipt);
        assert_eq!(delivered.status, "delivered");
        assert_eq!(delivered.message_id, id);
        eprintln!("physical receipts: accepted and delivered {id}");
        other
            .unregister(&other_handle)
            .await
            .expect("unregister other");
        sender
            .unregister(&reply_handle)
            .await
            .expect("unregister sender");
        receiver
            .unregister(&handle)
            .await
            .expect("unregister receiver");
        other.close_join().await.expect("join other client");
        receiver.close_join().await.expect("join receiver");
        sender.close_join().await.expect("join sender");
    })
    .await
    .expect("physical protocol failure deadline");

    let (a, b) = tokio::join!(owner.close(), owner.close());
    a.expect("stdin EOF plus observed exit code zero");
    b.expect("same joined outcome");
    assert!(owner.check_ready().is_err());
    owner.close().await.expect("idempotent close");
    assert!(
        HubClient::connect(&endpoint).await.is_err(),
        "joined pipe no longer exists"
    );
    second.check_ready().expect("second owner unaffected");
    // Drop is a synchronous ownership boundary, not a detached kill task.
    drop(second);
    assert!(
        HubClient::connect(&second_endpoint).await.is_err(),
        "dropped owner pipe gone"
    );

    let after = executable_hash(&executable);
    eprintln!("native executable post sha256={after}");
    assert_eq!(after, hash);
    eprintln!(
        "Physical ready, receipts, EOF exit and isolated drop verified; Native internal polling is outside this adapter."
    );
}

#[tokio::test]
async fn missing_executable_is_not_ready() {
    let path = std::env::temp_dir().join(format!("hh-chat-missing-{}.exe", uuid::Uuid::new_v4()));
    assert!(!path.exists());
    let result = NativeMessageHubOwner::start(&path).await;
    let error = match result {
        Ok(_) => panic!("missing executable became ready"),
        Err(error) => error,
    };
    assert_eq!(error.source, "host_hub");
    assert!(!path.exists());
}
