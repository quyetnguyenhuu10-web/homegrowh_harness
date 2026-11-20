# @hh/plugin — Plugin subsystem

`package/plugin/` là **một package duy nhất**, bao gồm ba trách nhiệm:

| Phần | Vị trí | Owner/trách nhiệm |
| --- | --- | --- |
| Loader | `src/index.ts`, `src/loader/` và các file public Loader | Nạp module, đọc/kiểm tra manifest, validate API |
| Protocol | `src/protocol.ts` (`@hh/plugin/protocol`) | Contract RPC dùng chung, instance identity, request/response |
| Service | `src/service/` | Capability discovery, dependency validation, instance registry và RPC dispatch |

Các plugin implementation vẫn thuộc `plugins/` (ví dụ `plugins/chat-workspace/`).
Session Runtime V2, Conversation Store và MCP Workspace đã thành library ở
`lib/`; chúng không còn manifest và không tham gia capability discovery.
Host CLI V2 chỉ sử dụng public protocol qua Message Hub; không import
implementation hay type của Loader. Plugin Service là process độc lập, và
chỉ Service mới sử dụng Loader bên trong.

### Cú pháp thống nhất của Plugin Service

```ts
const resolved = await plugins.resolve("session.model");
if (resolved.error) throw resolved.error;
const result = await resolved.value.invoke("get_active_model", {
    runtime_config_path: RUNTIME_CONFIG,
});
if (result.error) throw result.error;
console.log(result.value);
```

Host chỉ dùng `resolve` và `invoke(name, object)`; Service sở hữu routing,
capability identity, generation, correlation với Message Hub, kiểm tra API theo
`capabilities.provides[].apis` và chuyển kết quả về **một** `Result<T>`.
Phần `PluginHandle.call(name, ...args)` mô tả bên dưới là API tiện ích của
**Loader**, không phải giao thức Host ↔ Plugin Service.

Build package bằng `npm --prefix package/plugin run build` và kiểm tra bằng
`npm --prefix package/plugin test` cùng `npm --prefix package/plugin run typecheck`.
Loader được build ra `dist/`; tiến trình Plugin Service thuộc ứng dụng Chat Workspace,
được khởi động từ `plugins/chat-workspace/cli/service/plugin_service.public.ts`.
Gói `@hh/plugin` chỉ cung cấp registry, manifest và capability service API;
không sở hữu kết nối Message Hub hoặc vòng đời tiến trình Host.
chạy bằng Bun, sử dụng cùng public protocol.

Plugin implementation và các test Loader import qua package public API:

```ts
import * as plugin from "@hh/plugin";
```

Package exports trỏ tới entry đã build; mã gọi chỉ dùng tên public:

```ts
import { PluginRegistry, createPluginRuntime, get_error } from "@hh/plugin";
import { is_hh_error, normalize_error } from "@hh/error-contract";

// The application owns this dependency; @hh/plugin does not import it.
const errorPort = { is_hh_error, normalize_error };
const runtime = createPluginRuntime(errorPort);
const registry = runtime.registry;
// Both are exactly the canonical function objects (===), not wrappers.
runtime.is_hh_error === is_hh_error;
runtime.normalize_error === normalize_error;
```

Cài và build từ thư mục gốc repo:

```powershell
npm --prefix package/plugin ci
npm --prefix package/plugin run build
npm install
npm --prefix lib/session-runtime-v2 run build
```

`src/index.ts` là facade công khai. Chi tiết nằm trong `src/loader/`: manifest,
schema, module, invoke, handles, registry và types. Kiểu kết quả/lỗi
dùng chung nằm trong `src/result.contract.ts`; `ErrorPort` chỉ mô tả hai hàm
chuẩn hóa do Host cung cấp, còn `src/error.shared_leaf.ts` giữ thông tin lỗi
tại đúng catch site mà không sở hữu hoặc sao chép bộ normalizer.

## Schema lỗi duy nhất

Mọi lỗi công khai của loader và error queue dùng cùng envelope:

```ts
export type HHError = {
    source: string;
    operation: string;
    type: string;
    message: string;
    data: unknown[];
    causes: HHError[];
};

export type Result<T> =
    | { value: T; error: null }
    | { value: null; error: HHError };
```

`PluginLoaderError` là alias của `HHError`, `PluginResult<T>` là alias của
`Result<T>`. `data` chứa payload JSON mở: `code`, `errno`, `syscall`, `path`,
`stack`, `manifestPath`, `pluginId`, `apiId`, `direction`, `schema_errors`...
Các field này không nằm ở top-level. `causes` luôn là mảng lỗi cùng schema.
Thông tin level, timestamp, sequence và primary/secondary thuộc event.

Host truyền hai function `normalize_error` và `is_hh_error` nguyên bản từ
owner `@hh/error-contract` vào `ErrorPort` bắt buộc. Các hàm **không** còn được
export tĩnh bởi `@hh/plugin`: gọi qua owner chính thức hoặc qua đối tượng
`createPluginRuntime(errorPort)` để giữ danh tính hàm không đổi.

`normalize_error(value, { source, operation, data? })` chuyển exception tại
biên native thành `HHError`. Adapter giữ message, stack và các thuộc tính gốc;
`Error.cause` và từng lỗi trong `AggregateError.errors` đi vào `causes`.
Giá trị ngoài JSON như `undefined`, bigint và tham chiếu vòng được biểu diễn
bằng dữ liệu có type hoặc `$ref`, để serialize không mất thông tin.
Lỗi đã là `HHError` được trả nguyên tham chiếu. Loader chỉ wrap lỗi đó khi
thêm ngữ cảnh manifest/plugin/API; lỗi gốc nằm nguyên trong `causes`.

## API lấy lỗi

Hai cách truy cập cùng schema lỗi:

- `get_error({ result })` export trực tiếp của loader đọc
  `PluginResult.error` của thao tác loader cụ thể.
- Mọi plugin bắt buộc phải khai báo API `get_error()` chuẩn để host đọc
  error queue do chính plugin sở hữu.

Contract plugin `get_error()` không nhận tham số và trả `HHError[]` theo
FIFO. Mỗi lần gọi sẽ drain queue. `PluginErrorQueue.push()` trả lỗi đã chuẩn hóa;
plugin có thể throw chính lỗi đó để queue và loader cùng giữ identity của lỗi.
Loader cũng chuẩn hóa các entry thô từ plugin cũ trước khi validate output
của `get_error`. Output schema khai báo `type: "array"`, có thể ràng buộc
entry bằng schema `HHError`; `items: true` vẫn được chấp nhận cho tương thích.
Manifest của adapter loader ràng buộc từng entry theo `HHError`.

```ts
import { get_error, PluginRegistry } from "@hh/plugin";
import { is_hh_error, normalize_error } from "@hh/error-contract";

const errorPort = { is_hh_error, normalize_error };
const registry = new PluginRegistry(errorPort);
const result = await registry.load("plugins/example/plugin.json");
const error = get_error({ result });
if (error !== null) {
    console.error(JSON.stringify(error));
}
```

`package/plugin/plugin.json` cũng tuân theo contract plugin chung:
`id: 1`, `name: "get_error"`, input rỗng, output `HHError[]`.
`src/api.ts` giữ queue riêng cho adapter này; manifest trỏ tới `dist/api.js`.
Host có thể gọi qua handle:

```ts
const loaded = await registry.load("package/plugin/plugin.json");
if (loaded.error === null) {
    const retrieved = await loaded.value.call("get_error");
    if (retrieved.error === null) {
        for (const error of retrieved.value) {
            console.log(error);
        }
    }
}
```

Loader kiểm tra contract này ngay khi load manifest. Plugin thiếu `get_error`
hoặc khai báo sai input/output sẽ fail ở `manifest_validate`.

```ts
import { PluginErrorQueue } from "@hh/plugin";
import { is_hh_error, normalize_error } from "@hh/error-contract";

const errors = new PluginErrorQueue({ is_hh_error, normalize_error },
    { source: "example_plugin", operation: "invoke" });
// Trong catch của plugin:
// throw errors.push(error);
// Trong get_error(): return errors.drain();
```

## Nạp và gọi plugin

`load()` và API handle `invoke()` trả `{ value, error }`.
Thành công: `error === null`. Thất bại: `value === null`.
Kiểm tra `error !== null` để TypeScript thu hẹp kiểu kết quả.

Host có thể gọi API tổng quát bằng positional arguments qua
`PluginHandle.call(name, ...args)`. Với đường gọi này, thứ tự trong
`input.required[]` của `plugin.json` chính là thứ tự tham số. Loader tự
ánh xạ `args[i]` vào `input[required[i]]`, sau đó vẫn chạy validation input,
invoke plugin và validation output như `PluginApiHandle.invoke()`.

```ts
const registered = await loaded.value.call(
    "register_session",
    runtimeId,
    1n,
    config,
);
// input gửi vào plugin: { runtime_id: runtimeId, command_id: 1n, config }

const declared = await loaded.value.call("declare_request", runtimeId, 2n);
const started = await loaded.value.call("start_request", runtimeId, 3n);
// input gửi vào plugin: { runtime_id: runtimeId, command_id: 3n }
```

Nếu API không có `input.required[]`, tên API không tồn tại hoặc số tham số
không khớp, `call()` trả lỗi `api_resolve` / `argument_map`; loader không
đoán tên hay thứ tự tham số.

```ts
import { PluginRegistry } from "@hh/plugin";
import { is_hh_error, normalize_error } from "@hh/error-contract";

const registry = new PluginRegistry({ is_hh_error, normalize_error });
const loaded = await registry.load("plugins/example/plugin.json");
if (loaded.error !== null) {
    const error = loaded.error;
    console.error(JSON.stringify(error));
} else {
    const api = loaded.value.apis.find((api) => api.name === "run");
    if (api) {
        const result = await api.invoke({ message: "hello" });
        if (result.error !== null) {
            const error = result.error;
            console.error(JSON.stringify(error));
        } else {
            console.log(result.value);
        }
    }
}
```

Lỗi AJV giữ đầy đủ mảng `schema_errors` trong `data`, gồm keyword, params,
instancePath và schemaPath. Mỗi kết quả giữ snapshot riêng của mảng này.
Vi phạm hợp đồng có `code` và dữ liệu liên quan trong `data`; exception OS
giữ code, errno, syscall và path gốc. Mỗi kết quả giữ lỗi riêng; không có
trạng thái lastError chung.

Các output thành công, gồm `stream_error` trả `HHError`, `Result` hoặc event,
được chuyển nguyên trạng. EventPort tiếp tục giữ lỗi tại `data.error`; loader
không thêm field lifecycle vào `HHError` hay làm phẳng payload của event.

`loadAll(root)` trả `{ plugins, error }`, dừng tại lỗi đầu tiên và giữ
những plugin đã đăng ký trước đó trong cả kết quả và registry.
Thư mục không có `plugin.json` được bỏ qua; lỗi đọc khác được trả về.
`list()` tiếp tục trả danh sách handle đã đăng ký.

Manifest được kiểm tra theo `src/plugin.schema.json`; ID API phải là số
nguyên an toàn, ID/tên API phải duy nhất. Input/output tiếp tục được
kiểm tra bằng JSON Schema và `x-hh-type`.

Kết quả của loader bọc bên ngoài output của plugin. Interface
`Plugin.invoke(request)` trong module plugin vẫn trả output của chính
plugin; chỉ `PluginApiHandle.invoke(input)` trả `PluginResult<unknown>`.
