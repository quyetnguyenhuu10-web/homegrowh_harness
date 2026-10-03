# Báo cáo phần TypeScript/plugin sandbox mode

Ngày: 2026-10-02, Asia/Saigon. Phần được giao đã hoàn tất; native integration chờ chat gốc build executable mới.

Đã đọc `AGENTS.md`, `CONTRACT.md`, `docs/ERROR_SCHEMA.md` và contract plugin loader trước khi sửa. Chỉ sửa các file trong phạm vi được giao và báo cáo này. Không commit, không tạo chat hoặc subagent. Có đọc C++/runtime TOML để kiểm tra boundary, không chỉnh `lib/**`, `package/**`, `configs/**`, `docs/**`, `CONTRACT.md` hoặc README gốc.

## Thay đổi

- `SessionConfig.refresh_workspace` giữ tên, chuyển thành `SandboxRegistryMode = "refresh" | "reconcile"`; export type qua entrypoint plugin. Command builder và manifest reject boolean, `reuse`, missing hoặc giá trị sai theo HHError; command builder giữ field/value gốc.
- Runtime config loader yêu cầu `[runtime].refresh` là một trong hai enum string cho cả `open_runtime` và `set_credential`; không có bool compatibility/fallback. File runtime của chat gốc được giữ nguyên.
- Plugin manifest/package/package-lock tăng version từ `2.0.0` lên `3.0.0` vì input contract đổi kiểu; plugin framework `api_version` vẫn `1`. Session IPC yêu cầu version `3`; tool runtime stream vẫn version `1`.
- `open_runtime` chờ ready handshake version 3 trước khi trả runtime id. Version cũ/khác, thiếu version, EOF, lỗi native hoặc lỗi IPC trả HHError và cleanup startup. Ready packet gốc vẫn nằm trong event stream. Startup/cleanup errors và causes được bảo toàn.
- CLI mặc định workspace mode `reconcile` khi trường tùy chọn bị bỏ qua; boolean và giá trị sai bị reject trước khi gọi credential/runtime. `tests/session.json` chuyển explicit `true` thành `"refresh"` để giữ ý định cấu hình.
- Stress CLI nhận `--refresh-workspace=refresh|reconcile`, mặc định `reconcile`. Đã bỏ hoàn toàn `createRuntimeReuseSettings`, file `runtime-reuse` follower, mode bool và logic bootstrap registration. Mọi lane dùng cùng runtime TOML và khởi động độc lập đồng thời. Barrier chỉ giữ workload sau first tool result của mỗi lane. Khi một lane startup lỗi, harness dừng, mở barrier và join các lane; lỗi độc lập nằm trong `causes`, không đếm trùng cùng lỗi native.
- README giải thích native OS trực tiếp, không registry state/journal/pending/file lock trên đĩa, reconcile kiểm tra và sửa quyền lệch/thiếu, Linux Landlock theo từng child, worker sau dùng reconcile theo policy Session.
- Native tests chuyển sang opt-in `HH_SESSION_RUNTIME_INTEGRATION=1`. Thêm test native cho hai mode hợp lệ, rejection boolean/giá trị sai qua raw IPC và runtime TOML, đối xứng HHError giữa result/event/error stream/get_error. Streaming fixture đọc `node_executable` từ runtime TOML thay vì `process.execPath` để giữ path dưới executable directory được khai báo.

## File đã sửa/tạo

```text
plugins/session-api/README.md
plugins/session-api/package.json
plugins/session-api/package-lock.json
plugins/session-api/plugin.json
plugins/session-api/src/commands.ts
plugins/session-api/src/index.ts
plugins/session-api/src/settings.ts
plugins/session-api/src/runtime/host.ts
plugins/session-api/src/runtime/process.ts
plugins/session-api/test/commands.test.mjs
plugins/session-api/test/plugin.test.mjs
plugins/session-api/test/runtime.test.mjs
plugins/session-api/test/settings.test.mjs                 (mới)
plugins/session-api/test/integration.test.mjs
plugins/session-api/test/sandbox-modes-runtime.test.mjs    (mới)
plugins/session-api/test/streaming-runtime.test.mjs
plugins/session-api/test/support.mjs
plugins/session-api/test/fixtures/runtime.mjs
tests/session.json
tests/session_runtime_cli.ts
tests/session_runtime_cli/config.ts                      (mới)
tests/session_runtime_cli/config.test.ts                 (mới)
tests/stress/README.md
tests/stress/stress.ts
tests/stress/options.ts                                  (mới)
tests/stress/options.test.ts                             (mới)
tests/stress/campaign.ts                                 (mới)
tests/stress/campaign.test.ts                            (mới)
tests/sandbox-mode-delegation-report.md                  (mới)
```

`plugins/session-api/dist/**` đã được build lại bằng TypeScript compiler. Mock TOML fixtures được xóa bởi test cleanup; thư mục test/fixtures chỉ còn runtime.mjs.

## Kiểm tra đã chạy

Tại `plugins/session-api`:

```powershell
npm run typecheck
npm test
```

Kết quả cuối do chat gốc chạy trên Windows: typecheck PASS; **80/80 Session API tests PASS, 0 fail, 0 cancel, 0 skip** (56.579s), gồm native integration với executable protocol 3 đã build/stage. Protocol version 1/2/4 bị reject và version 3 được chấp nhận; HHError gốc giữ identity, data và causes. Các test Node mock/unit đã được kiểm chứng trong chat này; lượt native đầy đủ được chat gốc xác nhận.

Một lượt API trước đó có 77 pass, 2 fail, 1 cancel do IPC connect busy/EPIPE/timeout. Chạy riêng 4 ca liên quan đạt 4/4, rồi rerun toàn bộ đạt 80/80 như trên. Giữ lỗi/lượt flake gốc; không sửa production IPC để né lỗi.

Tại root:

```powershell
node --experimental-strip-types --test tests/session_runtime_cli/*.test.ts tests/stress/*.test.ts
```

Kết quả cuối: 26 pass, 0 fail. Gồm optional/default mode, boolean/giá trị sai, CLI stream/lifecycle, startup lane đồng thời, barrier, join cleanup và native error/cause preservation. Không chạy stress workload hay tải model.

Typecheck harness tại root cũng pass:

```powershell
node node_modules/typescript/lib/tsc.js --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --types node --typeRoots plugins/session-api/node_modules/@types --allowImportingTsExtensions tests/session_runtime_cli.ts tests/session_runtime_cli/config.test.ts tests/stress/stress.ts tests/stress/options.test.ts tests/stress/campaign.test.ts
```

Root không có `@types/node` riêng; dùng `--typeRoots` trỏ đến dependency sẵn có của plugin. Không cài thêm dependency.

Đã rà trong source/docs thuộc phạm vi: không còn boolean mode, protocol 2 active, bootstrap hoặc runtime-reuse follower implementation. `reuse`/boolean còn ở negative tests và lời giải thích rejection. Code Review Graph được cập nhật để kiểm tra phạm vi tác động; file reads và test kết quả là evidence chính.

## Kết quả tích hợp Windows cuối do chat gốc xác nhận

- Executable mới đã build/stage; SHA-256 staged khớp build. Chat gốc restage ownership của 85 generated artifacts về HP, giữ bytes giống nhau, để native WRITE_DAC khả dụng.
- **Sandbox native Windows: 5/5 PASS** — error schema, registry, process, directory scope và batch/concurrency. Junction ở root/ancestor/descendant và hard link đều bị từ chối, ACL của đích giữ nguyên, process không khởi chạy với link policy.
- Windows không tạo được file-symlink fixture vì lỗi native **ERROR_PRIVILEGE_NOT_HELD**. Không tính loại fixture này là đã verified trên Windows; Linux symlink coverage được kiểm chứng riêng ở phần dưới.
- **C++ Session: 9/9 PASS.** `tool_call_test` so sánh full JSON với lỗi public `sandbox::registry` gốc; không hardcode operation.
- **Session API: 80/80 PASS**, 0 fail/cancel/skip sau rerun; **root TypeScript: 26/26 PASS**, plugin typecheck PASS. Lượt IPC flake trước rerun được ghi ở phần test bên trên.
- Full native stress workload hoặc tải model không chạy trong chat này. Không còn follower config file hoặc persisted registry assumption cần tích hợp.

Không còn việc TypeScript/plugin bị chặn. Không đọc/ghi sandbox registry state, journal, pending hay file lock trên đĩa; không in API key/credential thật.

## Kiểm chứng Linux cuối — REJECT LINKS

Contract cuối: **từ chối symbolic link, junction/reparse point và hard link**; không theo link hoặc áp dụng policy cho đích link. Chỉ có hai mode `refresh`/`reconcile`, dùng OS trực tiếp; production không ghi state/cache/journal/pending/lock file. Source đã gỡ `link_targets`, `linked_path_index` và `follow_directory_symlink`. Linux kiểm tra component bằng `lstat` trước canonicalization; không sửa quyền filesystem của host.

Trong phần Linux này, chat chỉ ghi `build/linux-sandbox-native/**`, báo cáo này và fixture tạm được cấp phép ở `/tmp/hh-sandbox-native-*`; không sửa lib/package/test/TS/config production. Source C++ và test rejection do chat gốc cập nhật.

| Kiểm chứng | Kết quả cuối |
| --- | --- |
| 11 CPP sandbox, static archive và 3 native test ELF | Compile/link PASS |
| `registry_test` | PASS, gồm rejection ở root/component/trong cây, hard link, file symlink và dangling symlink; cả hai mode |
| `error_schema_test` | PASS |
| `process_test` | PASS: normal, file-root rejection, timeout, link-policy rejection trước startup |
| Fixture ext4 native bổ sung | PASS: 2 mode workspace read/write, 4 denial native, 12 link rejection, metadata/content đích giữ nguyên |
| Hash source và system package snapshots cuối | Không đổi |
| Cleanup fixture `/tmp` | Đã xác minh phạm vi và dọn hoàn toàn |

Build theo include path CMake thực: `-I lib/sandbox/include`, **`-I lib/sandbox/src`**, include nlohmann đã có trong build; `-std=c++20 -pthread -O0 -g0 -static`, private sysroot GCC. Không dùng `-idirafter` trong kết quả cuối. Không configure/build toàn repo Linux CMake hoặc Session executable Linux trong phạm vi này.

Ba test gốc đều PASS trong lượt build đầy đủ. Audit phát hiện `registry_test.cpp` được chat gốc xóa một include `<algorithm>` thừa trong lúc build; library CPP/header và hai test còn lại giữ nguyên. Đã relink/rerun registry từ hash cuối và PASS lại. Sau rà cuối, chat gốc thêm `O_NOFOLLOW` vào native rule open và sửa Error API thành `lstat(landlock_path)` cho đúng syscall thực tế. Đã xác minh delta đúng 2 CPP `linux/process.cpp`, `linux/landlock.cpp`, rebuild hai object này, reuse 9 object còn lại với source hash/flags/compile record khớp; cập nhật archive, relink và **chạy lại cả ba test** cùng fixture ext4 rồi PASS. [results.json](D:/homegrowh_harness/build/linux-sandbox-native/results.json) lưu source hash trước/sau, hash object reuse và các input rebuild. Logs build ban đầu: `logs/attempt-1790960184604586954/`; logs native fix cuối: `logs/attempt-1790962394162994325/`.

Fixture [rejection_enforcement.cpp](D:/homegrowh_harness/build/linux-sandbox-native/rejection_enforcement.cpp) link cùng archive nguồn ổn định và chạy static ELF trên **ext4 /dev/sdd**. Runtime RO và workspace RW là hai directory khác nhau; CWD workspace. Cả `refresh` và `reconcile` đều đọc/ghi file workspace thành công. Child `open(O_RDONLY)` và `open(O_WRONLY)` trên file ngoài policy đều trả **errno 13 / EACCES**, category `generic`, message `Permission denied`, API `open`; Error sáu field giữ path `/tmp/hh-sandbox-native-2i2_c5lp/fixture/denied/secret.txt`, `data`/`causes` nguyên cấu trúc. Đích denied không bị sửa.

Mỗi mode kiểm tra 6 case: root symlink, ancestor symlink, nested directory symlink, file symlink, hard link và dangling symlink. Cả **12/12** trả `unsupported_path`, giữ path gặp link và native mode/link count, `started=false`. Hard link thực có `links=2`, `mode=33152`; symlink root có `links=1`, `mode=41471`. Metadata mode/uid/gid/device/inode/link count và nội dung đích trước/sau giữ nguyên. Kết quả/cause/path đầy đủ: [rejection-enforcement-results.json](D:/homegrowh_harness/build/linux-sandbox-native/rejection-enforcement-results.json); logs: `logs/attempt-1790962817070675226/`. `/tmp/hh-sandbox-native-2i2_c5lp` được kiểm tra resolve dưới `/tmp` và đúng prefix trước recursive cleanup; `cleaned=true`.

Môi trường: Ubuntu 24.04.3 LTS x86_64, WSL2 kernel `6.6.87.2-microsoft-standard-WSL2`. Probe syscall và binary đều trả **Landlock ABI 3, errno 0**. Compiler GCC/G++ **13.3.0-6ubuntu2~24.04.1** được `apt-get download` rồi `dpkg-deb -x` vào private prefix `build/linux-sandbox-native/toolchain`; dùng binutils 2.42 có sẵn. APT indexes/cache/logs riêng nằm trong prefix, không apt install hoặc sửa global config. Các alias usr-merge/loader chỉ nằm trong private sysroot và resolve bên trong prefix.

Lỗi setup gốc được giữ: index APT cũ trả 404 cho libc6/libc6-dev `2.39-0ubuntu8.7` và linux-libc-dev `6.8.0-124.124` (exit 100), sau đó refresh index cô lập và download/extract thành công. Native stdout/stderr ở `logs/stale-apt-index-error.json`. Include collision với system `<linux/landlock.h>` được chat gốc sửa bằng rename detail header thành `landlock_policy.h`; diagnostics gốc giữ ở `results-include-collision.json`. Baseline linker dynamic thiếu đường usr-merge được giữ ở `results-dynamiclink-sysroot-error.json`; không thay đổi policy thư viện để né lỗi.

Một audit setup trước đó thấy 22 OS packages đổi phiên bản do **/usr/bin/unattended-upgrade** chạy nền; `/var/log/apt/history.log` và unattended-upgrades log xác nhận đầy đủ, lưu ở `system-package-history.json`. Runner không chạy install/upgrade hay thay updater. Các snapshot package của lượt build/relink/fixture cuối đều giống nhau (`system_packages_unchanged=true`); source hash cuối cũng giống nhau.

Giới hạn môi trường được giữ rõ: directory-only case của process test gốc chỉ Windows như trước. Probe syscall độc lập trên **9p/DrvFS /mnt/d** từng quan sát `execv` EACCES khi CWD ngoài root executable, kể cả có thêm rule riêng cho CWD; cùng rights/root/executable nhưng CWD ngay trong root executable thì PASS. Không kết luận điều này từ message hoặc thêm broad grant. Native rule/access/inode/mount/path ở `native-exec-policy-probe.json`; fixture ext4 cuối chứng minh policy runtime RO/workspace RW với CWD workspace và denial hoạt động trên filesystem Linux. Dynamic baseline có interpreter `/lib64/ld-linux-x86-64.so.2` ngoài policy và lỗi execv EACCES gốc; test cuối dùng static ELF theo chỉ dẫn đã được giao. Các logs thử trước chỉ là evidence lịch sử; hai file results được link ở trên là kết quả contract cuối.

Lệnh đã chạy cho kết quả cuối:

```powershell
wsl.exe -d Ubuntu --exec python3 /mnt/d/homegrowh_harness/build/linux-sandbox-native/verify_linux.py --build-only --skip-dynamic
wsl.exe -d Ubuntu --exec python3 /mnt/d/homegrowh_harness/build/linux-sandbox-native/relink_changed_tests.py
wsl.exe -d Ubuntu --exec python3 /mnt/d/homegrowh_harness/build/linux-sandbox-native/verify_linux.py --changed-only --skip-dynamic
wsl.exe -d Ubuntu --exec python3 /mnt/d/homegrowh_harness/build/linux-sandbox-native/run_rejection_enforcement.py
```

Runner giữ từng argv/stdout/stderr/exit code, Error sáu field và cause tree. Không in credential/API key. Không còn kiểm chứng Linux bị chặn.
