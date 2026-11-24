//! Explicit physical integration. Run against the installed Native capability,
//! never the Root service or a mocked file-lock response.
use hh_chat_backend::{
    backend::{
        repository_permission_owner::{
            AccessChoice, RepositoryPermissionOwner, SendPermissionSelection,
        },
        repository_store::RepositoryStore,
    },
    dependencies::{
        json_wire::WireValue as W,
        native_file_lock::{NativeFileLock, is_file_lock_contention},
    },
};
use std::{fs, path::PathBuf, sync::Arc};
#[tokio::test]
#[ignore = "requires explicit HH_TEST_NATIVE_EXE installed Native file-lock capability"]
async fn installed_native_lock_and_repository_permission_transaction() {
    let exe =
        PathBuf::from(std::env::var_os("HH_TEST_NATIVE_EXE").expect("explicit native executable"));
    assert!(exe.is_absolute() && exe.is_file());
    let root = std::env::temp_dir().join(format!("hh-native-integration-{}", uuid::Uuid::new_v4()));
    let repo = root.join("user-repo");
    let meta = root.join("meta");
    fs::create_dir_all(&repo).unwrap();
    let perms = Arc::new(RepositoryPermissionOwner::default());
    let store = RepositoryStore::open(&meta, &exe, perms.clone()).unwrap();
    let link = store.link("id", &repo, None).await.unwrap();
    let access = AccessChoice {
        id: "internet_client".into(),
        network_access: "internet_client".into(),
    };
    let selected = SendPermissionSelection {
        access: access.clone(),
        filesystem_mode: Some("workspace_rw_ask".into()),
        host_loopback: Some(true),
        read_only_folders: Some(vec![repo.to_string_lossy().into_owned()]),
    };
    let snapshot = perms
        .save_send_permissions(&link, &exe, &selected)
        .await
        .unwrap();
    assert!(snapshot.host_loopback);
    assert_eq!(snapshot.mode, "workspace_rw_ask");
    assert_eq!(snapshot.read_only_folders.len(), 1);
    let committed = fs::read(&link.repository_file).unwrap();
    let mut lease = perms
        .acquire_access(&link, &exe, &access, true)
        .await
        .unwrap();
    assert_eq!(lease.network_access, "internet_client");
    let pending = W::parse_js(lease.read().await.unwrap().as_str().unwrap()).unwrap();
    assert_eq!(
        pending
            .get("repository")
            .unwrap()
            .get("access")
            .unwrap()
            .as_str(),
        Some("pending")
    );
    assert_eq!(
        perms
            .read_access(&link, &exe, &[access.clone()])
            .await
            .unwrap(),
        access
    );
    let contention = NativeFileLock::open(&exe, &link.repository_file)
        .await
        .err()
        .expect("actual competing native lock must fail");
    assert!(is_file_lock_contention(&contention), "{contention:?}");
    lease.close().await.unwrap();
    lease.close().await.unwrap();
    assert_eq!(fs::read(&link.repository_file).unwrap(), committed);
    let model = W::parse_js(r#"{"model_id":"example","reasoning_effort":"high"}"#).unwrap();
    store.write_active_model("id", &model).await.unwrap();
    assert_eq!(store.read_active_model("id").await.unwrap(), Some(model));
    let mut stage = store.stage_unlink("id").await.unwrap();
    assert!(store.require_link("id").is_err());
    stage.rollback().await.unwrap();
    assert!(store.require_link("id").is_ok());
    store.unlink("id").await.unwrap();
    assert!(store.get("id").unwrap().is_none());
    assert!(repo.is_dir());
    store.close().await.unwrap();
    perms.close_all().await.unwrap();
    fs::remove_dir_all(root).unwrap();
}
