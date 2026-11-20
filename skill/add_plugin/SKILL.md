---
name: add-plugin
description: Quy trình tạo, sửa, build và triển khai plugin/extension Homegrowh Harness, gồm cơ chế nhúng, vòng đời panel/process và đăng ký model.
---

# Tạo hoặc cập nhật plugin Homegrowh Harness
luôn áp dụng luật docs/ENGINEERING_RULES.md cho plugin mới hoặc sửa plugin có sẵn
Áp dụng khi yêu cầu tạo, sửa, nhúng, cài đặt, xuất bản hoặc đăng ký model qua plugin/extension. **Đọc skill này trước khi sửa**; đối chiếu API thực tế nếu repository đã thay đổi. Plugin thông thường nằm trong `plugins/<id>/`. Đừng tự thêm logic nghiệp vụ vào renderer hoặc Host để né hợp đồng plugin.

## 1. Khảo sát, chọn kiểu plugin

1. Đọc `AGENTS.md`, `CONTRACT.md`, `docs/ENGINEERING_RULES.md`, `docs/ERROR_SCHEMA.md`; tra `package/plugin/src/plugin.schema.json`, `package/plugin/src/plugin.ts`, `host/desktop/src/extension_catalog.owner.ts` và plugin tương tự đang hoạt động. Đọc các file đang có trước khi sửa; giữ thay đổi chưa commit.
2. Chốt `id` (chữ thường, dấu gạch ngang), `capability`, vị trí hiển thị, quyền `filesystem/network`, chủ sở hữu trạng thái, lifecycle, API/response, đường build, yêu cầu model nếu có.
3. Phân biệt **ba trục độc lập**, không dùng một trường thay trường khác:

   | Trục | Khai báo | Ý nghĩa |
   | --- | --- | --- |
   | Logic | `logic = "embedded"` hoặc `"process"` trong `extension.toml` | Backend chạy trong Host hay tiến trình riêng do Host sở hữu |
   | View | `view = "right.panel"` hoặc `"service.models"` | Có panel UI Host nhúng hay chỉ dịch vụ đăng ký model |
   | Lifetime | `plugin.json.lifecycle.scope` và `switchLifecycle` ở UI (nếu có) | Vòng đời module/plugin và cách giữ/hủy panel khi chuyển |

4. Nếu người dùng nói "nhúng cả hai kiểu", cả `embedded` lẫn `process` đều hợp lệ; chọn theo yêu cầu cô lập. Nếu backend có thể crash, treo hoặc nặng, ưu tiên `process`; một lỗi logic `embedded` có thể ảnh hưởng Host vì thực thi cùng tiến trình.

## 2. Cấu trúc gói và khai báo catalog

Đối với plugin **agent tự tạo để publish**, tạo `plugins/<id>/extension.toml`, `plugins/<id>/plugin.json`, `plugins/<id>/package.json` (phải có `scripts.build`), entry logic và assets cần thiết. `extension.toml` động chỉ mô tả **một** `[[extension]]` đúng `id` và thư mục cùng tên. Plugin **shipped** khai báo trong `configs/extension.toml`; không tạo bản published trùng ID shipped. Khi sửa plugin có sẵn, đọc catalog và giữ nguyên danh tính, directory, quyền, mã model nếu chưa được yêu cầu đổi.

**Bản cài Windows không cần Bun hoặc npm/Node cài toàn cục.** Plugin do
agent tạo nằm trong `plugins/<id>/` của app root hiện tại (trong bộ cài:
`<install>/app/resources/app/plugins/<id>/`). Đừng dùng đường dẫn repo dev
`D:\homegrowh_harness` khi app chạy trên máy khác. Nếu đường dẫn này ngoài
workspace đang được cấp quyền, agent phải gọi `RequestWorkspaceAccess` và
chờ người dùng cho phép ghi trước khi tạo source. Sau đó `ExtensionDeploy`
vẫn cần popup Host phê duyệt. Không tự động nâng quyền.

Gói `package.json` bắt buộc có `scripts.build` chạy bằng Node/npm, ví dụ
`node scripts/build.mjs`. Build TypeScript/React có thể dùng compiler mà Host
đã đóng gói trong `HH_EXTENSION_ESBUILD_MODULE`. Trong ESM build script,
`const { build } = createRequire(import.meta.url)(process.env.HH_EXTENSION_ESBUILD_MODULE)`
(sau khi import `createRequire` từ `node:module`). Không sử dụng Bun hoặc
đòi npm install toàn cục. Dependency chưa đóng gói thì báo cho người dùng.
Ví dụ panel với backend cô lập:

```toml
version = 1

[[extension]]
id = "example"
name = "Example"
version = "1.0"
description = "Example panel"
icon = "plug"
location = "Right Panel"
capability = "panel.example"
view = "right.panel"
logic = "process"
process_entry = "dist/plugin.mjs"
process_order = "serial"
script = "embedded.js"
style = "embedded.css"
```

- Icon của extension có thể khai `icon = "asset:icon.svg"`, với `icon.svg` nằm ngay trong thư mục package `plugins/<id>/`. Catalog đọc SVG của package và chuyển thành icon hiển thị dùng màu `currentColor`, không đăng ký thêm nhánh tên icon hay đường SVG riêng trong Host. Asset được kiểm tra đường dẫn, giới hạn 32 KiB, tồn tại trước khi build/cài đặt; không dùng đường dẫn ngoài package. Các tên icon cũ tiếp tục được hỗ trợ.
- `logic = "embedded"`: bỏ hẳn `process_entry` và `process_order`. Host dùng PluginRegistry nạp module backend vào tiến trình Host; renderer vẫn ở panel riêng. Không hiểu `embedded` là backend nằm trong renderer.
- `logic = "process"`: bắt buộc `process_entry` và `process_order`; Host quản lý worker backend, gọi qua buffer với request/response. `serial` cho tác vụ có state phụ thuộc thứ tự; `parallel` khi các invoke độc lập và an toàn đồng thời. `process_entry` là đường dẫn POSIX tương đối dưới thư mục plugin, đuôi `.js/.mjs/.cjs`, không có `..`, backslash hoặc absolute path. Giá trị phải khớp `plugin.json.execution.entry` (được phép thêm `./`).
- `view = "right.panel"`: bắt buộc `script` và `style` là tên file đơn `.js/.css`, build ra `dist/<script>`, `dist/<style>`. Asset và backend do plugin sở hữu; Host chỉ cung cấp outlet và boundary.
- `view = "service.models"`: chỉ cho `capability = "models.register"`, không cần `script/style` hay UI panel. Nếu muốn màn hình setup cho model, dùng `right.panel` cùng capability `models.register`.
- Với plugin động đã được publish, `directory` nếu có phải khớp ID; với shipped, `directory` có thể chỉ tên thư mục thực khi khác ID.

## 3. Manifest, API và phân quyền

`plugin.json` phải theo `package/plugin/src/plugin.schema.json`: `id`, `version`, `api_version`, `execution`, `lifecycle`, `sandbox`, `references`, `capabilities`, `apis`, `data`. Ví dụ khung cho panel `example`:

```json
{
  "id": "example",
  "version": "1.0.0",
  "api_version": 1,
  "execution": { "mode": "module", "runtimes": ["node"], "entry": "./dist/plugin.mjs" },
  "lifecycle": { "scope": "host" },
  "sandbox": { "enabled": false, "filesystem": [], "network": "none" },
  "references": [],
  "capabilities": {
    "provides": [{ "capability": "panel.example", "apis": ["get_error", "describe", "open", "close"] }]
  },
  "apis": [
    { "id": 1, "name": "get_error", "input": { "type": "object", "additionalProperties": false, "required": [], "properties": {} }, "output": { "type": "array" } },
    { "id": 2, "name": "describe", "input": { "type": "object", "properties": {} }, "output": { "type": "object" } },
    { "id": 3, "name": "open", "input": { "type": "object", "properties": {} }, "output": { "type": "object" } },
    { "id": 4, "name": "close", "input": { "type": "object", "properties": {} }, "output": { "type": "object" } }
  ],
  "data": {}
}
```

- Định nghĩa schema input/output **đúng hợp đồng thực**, không để schema rỗng từ ví dụ nếu handler cần tham số: `describe({}) → {pluginId, entry: "panel.html"}`; `open({instanceId, repositoryPath?, rendererOrigin}) → {ready: true, url}`; `close({instanceId}) → {closed: true}`. Dùng ID API duy nhất; entry export `plugin` với `invoke({api,input})` và kết quả phù hợp schema. `get_error` bắt buộc có input object rỗng chuẩn và output array.
- `execution.mode = "module"` là giao thức loader trong `plugin.json`, **không phải** lựa chọn embedded/process của catalog. `lifecycle.scope` chấp nhận `host/session/invocation`; với extension desktop sống qua hội thoại đang xét, các ví dụ hiện hành dùng `host`. Không tự thay scope nếu owner/runtime chưa hỗ trợ semantic mong muốn.
- `capabilities.provides[].apis` là danh sách API được phép gọi qua capability. Dùng `routing: "host"` cho `models.register` để Host sở hữu phê duyệt/ủy quyền. Phân tách capability API setup khỏi provider API khi cần; không expose quyền không sử dụng.
- Khai `sandbox` theo đúng quyền cần thiết, `network: "none" | "internet_client"`; không giấu credential ở TOML, manifest, bundle UI, log hoặc response. Errors dùng 6 trường `source, operation, type, message, data[], causes[]` và giữ lỗi gốc.

## 4. Đăng ký và kết thúc vòng đời

**Giao thức gỡ cài đặt bắt buộc:** Mỗi plugin có thể cài/gỡ phải đăng ký API
`uninstall` trong `plugin.json` (khai trong `apis[]` và
`capabilities.provides[].apis`). Input là object rỗng; output tối thiểu
`{ "uninstalled": true }`, tùy chọn `message: string`. Extension hoàn toàn
tự quyết định việc có dọn cookie, profile, backend, credential hoặc dữ liệu riêng
hay không, và thực hiện thông qua tài nguyên chính nó sở hữu. Host tuyệt đối
không nhận danh sách thao tác dọn dẹp, không thực thi `effects`, không chọn
partition hay xóa dữ liệu thay extension. Host chỉ đóng view, gọi API do
extension đăng ký, đợi xác nhận, cập nhật danh sách cài đặt và giải phóng
runtime. API
trả lỗi, thiếu `uninstalled: true`, hoặc Host gặp lỗi thì không được công bố
gỡ thành công; chuyển HHError đầy đủ qua banner chuẩn. Banner cửa hàng dùng
trạng thái warning (đang xử lý), success (hoàn tất), error (lỗi giữ đến khi đóng),
theo cơ chế Chat Workspace.

**Backend process/embedded**: Host sở hữu resolve/start, stage, promote, release và shutdown. Với `logic = "process"`, manifest có thể khai `execution.runtimes = ["node"]` hoặc `["electron"]`. Electron là tiến trình main riêng của extension, không nhúng backend vào Electron Host; runtime chung giữ cùng giao thức IPC và quyền sở hữu vòng đời. Mỗi `open` gắn với `instanceId` do Host cấp; `close` giải phóng listener, HTTP server, timer, tài nguyên riêng của instance đúng một lần. Với `process`, IPC result phải về đúng request đang chờ; lỗi process không được tự ghi kết quả vào lịch sử provider. Nếu plugin có gateway, khai báo owner và cleanup rõ ràng.

**Panel renderer**: Asset `embedded.js` gọi `window.hostViewRegistry.register({ extensionId, viewIds, switchLifecycle, mount })` khi được Host nạp. `mount({runtimeId,slotIds,assetBase})` trả về hàm disposer. Host xác minh script/ID, nạp vào outlet và quản lý việc chuyển panel:

- `switchLifecycle: "dispose"` (mặc định): khi clear/switch, Host unmount và gọi `close` theo hàng đợi teardown.
- `switchLifecycle: "retain"`: khi đổi tab/hội thoại, Host park DOM/instance rồi restore khi quay lại, không gọi lại `open` hay mount cho cùng instance. Khi uninstall/reload/shutdown mới dispose/close. State cần sống lâu nằm ở owner của extension, không chuyển về UI Host.
- Đăng ký `switchLifecycle` qua contribution đúng `extensionId`; không gửi lifecycle IPC tùy tiện hoặc đăng ký trùng. Đổi repository nên xử lý qua API `set_repository` nếu plugin hỗ trợ và cập nhật state đúng owner. Khi navigation mới, revision/generation cũ bị vô hiệu; không áp kết quả mở panel cũ lên panel mới.

Xem mẫu `plugins/github/src/panel/embedded.ts`, `host/desktop/src/view_contributions.owner.ts`, `host/desktop/src/desktop_host.panel_lifecycle.support_public.ts`. Panel hỏng phải báo lỗi trong outlet/Result; extension không tự can thiệp trạng thái Host.

## 5. Đăng ký model (chỉ khi capability = models.register)

1. Khai trong TOML `capability = "models.register"`, `requested_apis = ["chat_workspace.models.register", "chat_workspace.models.refresh"]`, `model_prefixes = ["example/"]`. Prefix duy nhất, có dấu `/` cuối, không trùng/chồng prefix extension khác; nhiều nhất 16 prefix. View chọn `service.models` hoặc `right.panel` nếu có setup UI.
2. `plugin.json.capabilities.provides` có `{ "capability": "models.register", "routing": "host", "apis": ["extension_models", "describe", ...] }`; mỗi API phải có khai báo `apis[]` cùng tên/id/schema. Model extension nên tách các API cung cấp provider ra capability riêng nếu có.
3. Trong backend, implement `extension_models({})` trả envelope `{ value: [definitions], error: null }`. Model definition có `model_id` bắt đầu bằng prefix đã khai; `name`, `credential_id`, `active_endpoint`, `context_limit`, `compact_threshold`, `include_thinking_in_history`, `reasoning_efforts` và optional `reasoning_effort`, `multimodal`. Mỗi extension đăng ký 1–32 model, không trùng `model_id`, `compact_threshold < context_limit`.
4. **Đúng đường ủy quyền**: Host gọi `extension_models`, kiểm tra capability/namespace rồi chuyển qua `models_register` kèm host authorization tới Chat Workspace. Extension không gọi thẳng DB/model registry hoặc tự nhét model vào renderer. Khi khởi động Host `models_reserve` namespace và khôi phục đăng ký từ extension installed; refresh đi qua Host `models_refresh`; uninstall thì `models_unregister`.
5. Endpoint phải thực sự hoạt động và đáp ứng giao thức model/protocol Harness; credential lưu qua cơ chế thích hợp. Xem `plugins/codex_gateway/src/models.mjs`, `host/desktop/src/desktop_host.models.support_public.ts`, `package/chat-workspace/src/backend/model_registration.public.ts`.

**Lưu ý runtime hiện hành:** namespace được reserve lúc Host khởi động. Nếu vừa publish một model extension hoàn toàn mới trong phiên Host hiện tại, `ExtensionDeploy(install:true)` có thể thất bại khi đăng ký vì namespace chưa được reserve. Kiểm tra đường Host `models_reserve` và báo rõ giới hạn này; không giả mạo host authorization hoặc gọi trực tiếp registry để vượt quyền.

Ví dụ định nghĩa tối thiểu (đổi theo endpoint/provider có thật):

```js
{
  model_id: "example/model-one",
  name: "Example Model",
  credential_id: "example/local",
  active_endpoint: "http://127.0.0.1:12345/v1/responses",
  context_limit: 128000,
  compact_threshold: 96000,
  include_thinking_in_history: false,
  reasoning_efforts: ["low", "medium", "high"],
  reasoning_effort: "medium"
}
```

## 6. Build, kiểm thử, publish và cài đặt

1. Build từ `package.json` bằng `npm run build` trong thư mục plugin. Với process, đảm bảo output của `process_entry` tồn tại và export `plugin.invoke`; với panel, `dist/<script>` và `dist/<style>` tồn tại; `describe`, `open`, `close` và `extension_models` (nếu có) đúng manifest. Kiểm tra ID/capability nhất quán ở TOML ↔ manifest ↔ runtime ↔ UI.
2. Test theo owner: schema/loader, panel mount/dispose và retain, process error/crash/cleanup, serial/parallel, model namespace + registration + refresh, lỗi stage. Lệnh tham khảo: `bun test host/desktop/test/extension-catalog.test.ts`, `bun test host/desktop/test/agent-deploy-owner.test.ts`, tests trong `plugins/<id>/tests/`, `npm --prefix host/desktop run typecheck`. Nếu code/runtime thay đổi đáng kể, chạy kiểm tra phù hợp theo `docs/VERIFICATION.md`.
3. Dùng `ExtensionList({})` kiểm tra catalog. **Chỉ xuất bản**: `ExtensionDeploy({"extensionId":"example","install":false})`; Host build/publish/refresh catalog nhưng không thay thế backend đang chạy. **Cài/nhúng chính thức**: `ExtensionDeploy({"extensionId":"example","install":true})`; luồng approval của người dùng đi qua tool đang chờ. Host build → stage candidate → validate (và model register nếu có) → publish → đóng panel liên quan → promote → install → discard stage → notify renderer. Lỗi ở candidate trước promote không được hạ phiên đang hoạt động.
4. Mở panel đã cài với `ExtensionOpen({"extensionId":"example"})` (chỉ có ý nghĩa nếu view là `right.panel`). Đối chiếu `ExtensionList`, mở/đổi panel, reload, kiểm tra model selector/refresh và trạng thái lỗi. Không tự sửa DB hay chèn tool result; kết quả lệnh deploy phải trả về đúng tool call đang chờ.
5. Báo lại: file đã tạo/sửa, kiểu logic/view/lifecycle đã chọn, model prefixes/API đăng ký, kiểm thử đã chạy và kết quả; nếu chưa deploy thì nói rõ. Tránh sửa `configs/extension.toml` cho plugin động do agent tạo khi cơ chế publish hỗ trợ `plugins/<id>/extension.toml`.
