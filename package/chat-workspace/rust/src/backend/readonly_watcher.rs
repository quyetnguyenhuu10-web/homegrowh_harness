//! Chat-owned read-only folder change notifications. No directory polling.
//! Root recursive + ancestor nonrecursive watches match the source fs.watch
//! selection. The owner emits invalidation directories, not permission decisions.
use crate::dependencies::error_contract::HhError;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
type R<T> = Result<T, HhError>;
type Callback = Arc<dyn Fn(String, Vec<Option<PathBuf>>) + Send + Sync>;
fn failure(message: &str) -> HhError {
    HhError::new(
        "chat_workspace",
        "readonly_folder_watch",
        "exception",
        message,
    )
}

pub struct ReadonlyWatcher {
    root: PathBuf,
    paths: Vec<PathBuf>,
    #[cfg(windows)]
    owner: Option<windows::Owner>,
}
impl ReadonlyWatcher {
    /// The callback is called on a dedicated event thread. It must enqueue
    /// reconciliation without blocking on this owner or closing it reentrantly.
    pub fn start(
        conversation_id: String,
        root: PathBuf,
        paths: Vec<PathBuf>,
        on_change: impl Fn(String, Vec<Option<PathBuf>>) + Send + Sync + 'static,
    ) -> R<Self> {
        let callback: Callback = Arc::new(on_change);
        #[cfg(windows)]
        {
            let owner =
                windows::Owner::start(conversation_id, root.clone(), paths.clone(), callback)?;
            Ok(Self {
                root,
                paths,
                owner: Some(owner),
            })
        }
        #[cfg(not(windows))]
        {
            let _ = (conversation_id, root, paths, callback);
            Err(failure(
                "Native read-only folder notifications require Windows",
            ))
        }
    }
    pub fn matches(&self, root: &Path, paths: &[PathBuf]) -> bool {
        self.root == root && self.paths == paths
    }
    /// Stop all OS reads, discard pending debounce, and join owned threads.
    pub fn close(&mut self) -> R<()> {
        #[cfg(windows)]
        if let Some(mut owner) = self.owner.take() {
            owner.close()?;
        }
        Ok(())
    }
}
impl Drop for ReadonlyWatcher {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{
        collections::{HashMap, HashSet},
        ffi::{OsString, c_void},
        io,
        os::windows::ffi::{OsStrExt, OsStringExt},
        path::Component,
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc,
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    type Handle = *mut c_void;
    const INVALID_HANDLE: Handle = -1isize as Handle;
    const INFINITE: u32 = 0xffff_ffff;
    const WAIT_OBJECT_0: u32 = 0;
    const FILE_LIST_DIRECTORY: u32 = 1;
    const FILE_SHARE_ALL: u32 = 7;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    // Node/libuv's Windows directory invalidation categories:
    // file/dir name, attributes, size, last write and security.
    const FILTER: u32 = 0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x100;
    const ERROR_IO_PENDING: i32 = 997;
    const ERROR_OPERATION_ABORTED: i32 = 995;
    const ERROR_NOT_FOUND: i32 = 1168;
    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        event: Handle,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            security: *mut c_void,
            creation: u32,
            flags: u32,
            template: Handle,
        ) -> Handle;
        fn CreateEventW(
            security: *mut c_void,
            manual: i32,
            initial: i32,
            name: *const u16,
        ) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn SetEvent(handle: Handle) -> i32;
        fn ResetEvent(handle: Handle) -> i32;
        fn ReadDirectoryChangesW(
            handle: Handle,
            buffer: *mut c_void,
            size: u32,
            subtree: i32,
            filter: u32,
            returned: *mut u32,
            overlapped: *mut Overlapped,
            completion: *mut c_void,
        ) -> i32;
        fn GetOverlappedResult(
            handle: Handle,
            overlapped: *mut Overlapped,
            returned: *mut u32,
            wait: i32,
        ) -> i32;
        fn CancelIoEx(handle: Handle, overlapped: *mut Overlapped) -> i32;
        fn WaitForMultipleObjects(
            count: u32,
            handles: *const Handle,
            all: i32,
            timeout: u32,
        ) -> u32;
    }
    // HANDLE is an opaque kernel value; usize owns it and allows transfer.
    struct Owned(usize);
    impl Owned {
        fn raw(&self) -> Handle {
            self.0 as Handle
        }
        fn from_raw(raw: Handle) -> io::Result<Self> {
            if raw.is_null() || raw == INVALID_HANDLE {
                Err(io::Error::last_os_error())
            } else {
                Ok(Self(raw as usize))
            }
        }
        fn event() -> io::Result<Self> {
            Self::from_raw(unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) })
        }
        fn directory(path: &Path) -> io::Result<Self> {
            let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            Self::from_raw(unsafe {
                CreateFileW(
                    name.as_ptr(),
                    FILE_LIST_DIRECTORY,
                    FILE_SHARE_ALL,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                    std::ptr::null_mut(),
                )
            })
        }
    }
    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.raw());
            }
        }
    }
    fn os_error(error: &io::Error) -> HhError {
        HhError::from_std_error("chat_workspace", "readonly_folder_watch", error)
    }
    fn absolute(path: &Path) -> io::Result<PathBuf> {
        let mut out = PathBuf::new();
        for part in std::path::absolute(path)?.components() {
            match part {
                Component::CurDir => {}
                Component::ParentDir => {
                    if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                        out.pop();
                    }
                }
                _ => out.push(part.as_os_str()),
            }
        }
        Ok(out)
    }
    // Windows source normalizes strings with JS toLowerCase before comparison.
    // Keep unpaired UTF16 units distinct instead of replacing them.
    fn key(path: &Path) -> Vec<u16> {
        let mut out = Vec::new();
        for ch in char::decode_utf16(path.as_os_str().encode_wide()) {
            match ch {
                Ok(ch) => {
                    for lower in ch.to_lowercase() {
                        let mut units = [0; 2];
                        out.extend_from_slice(lower.encode_utf16(&mut units));
                    }
                }
                Err(e) => out.push(e.unpaired_surrogate()),
            }
        }
        out
    }
    fn prefix(left: &[u16], right: &[u16]) -> bool {
        left == right
            || left.starts_with(right)
                && (right.last() == Some(&(b'\\' as u16))
                    || left.get(right.len()) == Some(&(b'\\' as u16)))
    }
    fn related(a: &Path, b: &Path) -> bool {
        let a = key(a);
        let b = key(b);
        prefix(&a, &b) || prefix(&b, &a)
    }
    #[derive(Clone)]
    struct Target {
        path: PathBuf,
        recursive: bool,
    }
    fn targets(root: &Path, paths: &[PathBuf]) -> Vec<Target> {
        let mut indices = HashMap::<Vec<u16>, usize>::new();
        let mut out = Vec::<Target>::new();
        let mut add = |path: &Path, recursive: bool| {
            let k = key(path);
            if let Some(&i) = indices.get(&k) {
                if recursive {
                    out[i] = Target {
                        path: path.to_owned(),
                        recursive,
                    };
                }
            } else {
                indices.insert(k, out.len());
                out.push(Target {
                    path: path.to_owned(),
                    recursive,
                });
            }
        };
        add(root, true);
        for subject in std::iter::once(root).chain(paths.iter().map(PathBuf::as_path)) {
            let mut current = subject;
            while let Some(parent) = current.parent() {
                add(parent, false);
                current = parent;
            }
        }
        out
    }
    enum Signal {
        Change(Option<PathBuf>),
        Stop,
    }
    fn notify(tx: &mpsc::Sender<Signal>, dir: Option<PathBuf>) {
        let _ = tx.send(Signal::Change(dir));
    }
    // FILE_NOTIFY_INFORMATION, variable-length UTF16 names, offsets relative
    // to each record. Reject malformed records/overflow as broad invalidation.
    fn decode(bytes: &[u8]) -> Option<Vec<(u32, PathBuf)>> {
        if bytes.is_empty() {
            return None;
        }
        let mut offset = 0usize;
        let mut items = vec![];
        loop {
            let rest = bytes.get(offset..)?;
            let next = u32::from_le_bytes(rest.get(..4)?.try_into().ok()?) as usize;
            let action = u32::from_le_bytes(rest.get(4..8)?.try_into().ok()?);
            let len = u32::from_le_bytes(rest.get(8..12)?.try_into().ok()?) as usize;
            if len == 0 || len % 2 != 0 || !(1..=5).contains(&action) {
                return None;
            }
            let end = 12usize.checked_add(len)?;
            let units = rest
                .get(12..end)?
                .chunks_exact(2)
                .map(|p| u16::from_le_bytes([p[0], p[1]]))
                .collect::<Vec<_>>();
            let path = PathBuf::from(OsString::from_wide(&units));
            if path.is_absolute()
                || path
                    .components()
                    .any(|c| !matches!(c, Component::Normal(_)))
            {
                return None;
            }
            items.push((action, path));
            if next == 0 {
                return Some(items);
            }
            if next < end || next % 4 != 0 {
                return None;
            }
            offset = offset.checked_add(next)?;
        }
    }
    fn arm(
        handle: &Owned,
        event: &Owned,
        ov: &mut Overlapped,
        buffer: &mut [u32],
        recursive: bool,
    ) -> io::Result<()> {
        if unsafe { ResetEvent(event.raw()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        *ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            event: event.raw(),
        };
        let ok = unsafe {
            ReadDirectoryChangesW(
                handle.raw(),
                buffer.as_mut_ptr().cast(),
                (buffer.len() * 4) as u32,
                i32::from(recursive),
                FILTER,
                std::ptr::null_mut(),
                ov,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(ERROR_IO_PENDING) {
                return Err(e);
            }
        }
        Ok(())
    }
    // Cancel only this handle's pending operation, then wait for its terminal
    // completion before freeing OVERLAPPED/buffer/event. ERROR_NOT_FOUND means
    // completion raced cancellation; still collect it.
    fn cancel_pending(handle: &Owned, ov: &mut Overlapped) -> io::Result<()> {
        let result = unsafe { CancelIoEx(handle.raw(), ov) };
        let cancel_error = if result == 0 {
            let e = io::Error::last_os_error();
            (e.raw_os_error() != Some(ERROR_NOT_FOUND)).then_some(e)
        } else {
            None
        };
        let mut n = 0;
        let ok = unsafe { GetOverlappedResult(handle.raw(), ov, &mut n, 1) };
        if let Some(e) = cancel_error {
            return Err(e);
        }
        if ok == 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(ERROR_OPERATION_ABORTED) {
                return Err(e);
            }
        }
        Ok(())
    }
    fn run(
        target: Target,
        root: Arc<PathBuf>,
        paths: Arc<Vec<PathBuf>>,
        stop: Arc<Owned>,
        tx: mpsc::Sender<Signal>,
        ready: mpsc::SyncSender<()>,
    ) -> R<()> {
        let handle = match Owned::directory(&target.path) {
            Ok(h) => h,
            Err(e) => {
                if !matches!(e.raw_os_error(), Some(2 | 3 | 267)) {
                    notify(&tx, None);
                }
                let _ = ready.send(());
                return Ok(());
            }
        };
        let event = match Owned::event() {
            Ok(e) => e,
            Err(_) => {
                notify(&tx, None);
                let _ = ready.send(());
                return Ok(());
            }
        };
        let mut buffer = vec![0u32; 16 * 1024];
        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            event: event.raw(),
        };
        if arm(&handle, &event, &mut ov, &mut buffer, target.recursive).is_err() {
            notify(&tx, None);
            let _ = ready.send(());
            return Ok(());
        }
        let _ = ready.send(());
        let handles = [stop.raw(), event.raw()];
        loop {
            let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
            if wait == WAIT_OBJECT_0 {
                return cancel_pending(&handle, &mut ov).map_err(|e| os_error(&e));
            }
            if wait != WAIT_OBJECT_0 + 1 {
                let e = io::Error::last_os_error();
                let _ = cancel_pending(&handle, &mut ov);
                notify(&tx, None);
                return Err(os_error(&e));
            }
            let mut n = 0u32;
            let ok = unsafe { GetOverlappedResult(handle.raw(), &mut ov, &mut n, 0) };
            if ok == 0 {
                notify(&tx, None);
                return Ok(());
            }
            let bytes = unsafe {
                std::slice::from_raw_parts(
                    buffer.as_ptr().cast::<u8>(),
                    (n as usize).min(buffer.len() * 4),
                )
            };
            let records = decode(bytes);
            // Rearm before publishing the previous batch to minimize the
            // kernel notification gap. The decoded paths own their data.
            if arm(&handle, &event, &mut ov, &mut buffer, target.recursive).is_err() {
                notify(&tx, None);
                return Ok(());
            }
            match records {
                None => notify(&tx, None),
                Some(records) => {
                    for (action, path) in records {
                        if action != 3 && !target.path.exists() {
                            notify(&tx, None);
                            return cancel_pending(&handle, &mut ov).map_err(|e| os_error(&e));
                        }
                        let changed = target.path.join(path);
                        if related(&changed, &root) || paths.iter().any(|p| related(&changed, p)) {
                            notify(&tx, changed.parent().map(Path::to_owned));
                        }
                    }
                }
            }
        }
    }
    fn dispatch(
        id: String,
        callback: Callback,
        rx: mpsc::Receiver<Signal>,
        closed: Arc<AtomicBool>,
    ) {
        while let Ok(first) = rx.recv() {
            let Signal::Change(first) = first else {
                return;
            };
            if closed.load(Ordering::Acquire) {
                return;
            }
            let deadline = Instant::now() + Duration::from_millis(80);
            let mut seen = HashSet::from([first.clone()]);
            let mut pending = vec![first];
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                match rx.recv_timeout(remaining) {
                    Ok(Signal::Change(dir)) => {
                        if seen.insert(dir.clone()) {
                            pending.push(dir);
                        }
                    }
                    Ok(Signal::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                }
            }
            if !closed.load(Ordering::Acquire) {
                callback(id.clone(), pending);
            }
        }
    }
    pub(super) struct Owner {
        stop: Arc<Owned>,
        closed: Arc<AtomicBool>,
        tx: mpsc::Sender<Signal>,
        workers: Vec<JoinHandle<R<()>>>,
        dispatch: Option<JoinHandle<()>>,
    }
    impl Owner {
        pub(super) fn start(
            id: String,
            root: PathBuf,
            paths: Vec<PathBuf>,
            callback: Callback,
        ) -> R<Self> {
            let root = Arc::new(absolute(&root).map_err(|e| os_error(&e))?);
            let paths = Arc::new(
                paths
                    .iter()
                    .map(|p| absolute(p))
                    .collect::<io::Result<Vec<_>>>()
                    .map_err(|e| os_error(&e))?,
            );
            let stop = Arc::new(Owned::event().map_err(|e| os_error(&e))?);
            let closed = Arc::new(AtomicBool::new(false));
            let (tx, rx) = mpsc::channel();
            let mut owner = Self {
                stop,
                closed,
                tx,
                workers: vec![],
                dispatch: None,
            };
            // Arm all real OS watches before returning the owner.
            let mut ready = vec![];
            for target in targets(&root, &paths) {
                let (send, recv) = mpsc::sync_channel(1);
                let (r, p, s, t) = (
                    root.clone(),
                    paths.clone(),
                    owner.stop.clone(),
                    owner.tx.clone(),
                );
                match thread::Builder::new()
                    .name("chat-readonly-watch".into())
                    .spawn(move || run(target, r, p, s, t, send))
                {
                    Ok(worker) => {
                        owner.workers.push(worker);
                        ready.push(recv);
                    }
                    Err(e) => {
                        let _ = owner.close();
                        return Err(os_error(&e));
                    }
                }
            }
            for recv in ready {
                if recv.recv().is_err() {
                    let _ = owner.close();
                    return Err(failure("Read-only folder watcher failed to start"));
                }
            }
            let closed = owner.closed.clone();
            match thread::Builder::new()
                .name("chat-readonly-dispatch".into())
                .spawn(move || dispatch(id, callback, rx, closed))
            {
                Ok(worker) => owner.dispatch = Some(worker),
                Err(e) => {
                    let _ = owner.close();
                    return Err(os_error(&e));
                }
            }
            Ok(owner)
        }
        pub(super) fn close(&mut self) -> R<()> {
            self.closed.store(true, Ordering::Release);
            let mut errors = vec![];
            if unsafe { SetEvent(self.stop.raw()) } == 0 {
                return Err(os_error(&io::Error::last_os_error()));
            }
            let _ = self.tx.send(Signal::Stop);
            for worker in self.workers.drain(..) {
                match worker.join() {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => errors.push(e),
                    Err(_) => errors.push(failure("Read-only folder watch thread panicked")),
                }
            }
            if let Some(worker) = self.dispatch.take() {
                if worker.join().is_err() {
                    errors.push(failure("Read-only folder dispatch thread panicked"));
                }
            }
            if errors.is_empty() {
                Ok(())
            } else {
                Err(HhError::aggregate(
                    "chat_workspace",
                    "readonly_folder_watch",
                    "Read-only folder watcher cleanup failed",
                    vec![],
                    errors,
                ))
            }
        }
    }
    impl Drop for Owner {
        fn drop(&mut self) {
            let _ = self.close();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn actual_windows_directory_notification_and_join() {
            let root = std::env::temp_dir().join(format!("hh-readonly-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&root).unwrap();
            let selected = root.join("selected");
            std::fs::create_dir(&selected).unwrap();
            let (tx, rx) = mpsc::channel();
            let mut watcher = ReadonlyWatcher::start(
                "c".into(),
                root.clone(),
                vec![selected.clone()],
                move |id, dirs| {
                    let _ = tx.send((id, dirs));
                },
            )
            .unwrap();
            assert!(watcher.matches(&root, std::slice::from_ref(&selected)));
            std::fs::write(selected.join("changed.txt"), b"actual filesystem event").unwrap();
            let (id, dirs) = rx
                .recv_timeout(Duration::from_secs(10))
                .expect("native notification");
            assert_eq!(id, "c");
            assert!(
                dirs.iter()
                    .any(|d| d.as_ref().is_some_and(|p| key(p) == key(&selected))),
                "{dirs:?}"
            );
            watcher.close().unwrap();
            watcher.close().unwrap();
            std::fs::remove_dir_all(&root).unwrap();
        }
        #[test]
        fn targets_and_related_paths_match_source() {
            let root = PathBuf::from(r"C:\repo");
            let outside = PathBuf::from(r"D:\a\b");
            let found = targets(&root, &[outside.clone()]);
            assert!(found.iter().any(|t| t.path == root && t.recursive));
            assert!(
                found
                    .iter()
                    .any(|t| t.path == Path::new(r"D:\a") && !t.recursive)
            );
            assert!(related(&root, Path::new(r"c:\REPO\child")));
            assert!(!related(&root, Path::new(r"c:\repository")));
        }
    }
}
