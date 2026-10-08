# Stream Router Idea

## Mục tiêu

Tạo một lớp giao tiếp trung tâm giữa Host, Session và các thành phần khác, nhưng **không dùng một global message bus chứa toàn bộ request**.

Mỗi luồng phải được cô lập bằng một `Stream` riêng. Thành phần nào thuộc luồng nào thì chỉ emit/listen trong stream đó.

## Ý tưởng cốt lõi

```text
Transport / Router
        │
        ├── Stream A
        │     ├── producer
        │     ├── subscribers
        │     └── lifecycle riêng
        │
        ├── Stream B
        │     ├── producer
        │     ├── subscribers
        │     └── lifecycle riêng
        │
        └── Stream C
              ├── producer
              ├── subscribers
              └── lifecycle riêng
```

Không có một kho message chung để tất cả thành phần cùng nghe rồi tự filter `streamId`.

Router chỉ quản lý việc tạo, tìm và đóng stream.

## Message

Message mang semantic bằng `action`.

```ts
export type StreamMessage<T = unknown> = {
  action: string
  data: T
}
```

Ví dụ:

```ts
stream.emit({
  action: "chat.send",
  data: {
    content: "hello",
  },
})
```

Subscriber đăng ký đúng action cần xử lý:

```ts
stream.on("chat.send", async (message) => {
  await session.send(message.data.content)
})
```

## Stream API

```ts
export interface Stream {
  emit<T = unknown>(message: StreamMessage<T>): void

  on<T = unknown>(
    action: string,
    handler: (message: StreamMessage<T>) => void | Promise<void>,
  ): () => void

  close(): void
}
```

`on()` trả về hàm unsubscribe.

`close()` giải phóng toàn bộ listener và tài nguyên thuộc stream đó.

## Router API

```ts
export interface StreamRouter {
  openStream(id: string): Stream
  getStream(id: string): Stream | undefined
  closeStream(id: string): void
}
```

Caller không tự quản lý map listener hoặc tự filter message theo ID.

## Đăng ký mở rộng không cần sửa core

Router phải được thiết kế để module khác có thể đăng ký action/handler một cách động mà **không cần sửa code trong router hoặc Session/Host core**.

Không dùng kiểu:

```ts
switch (message.action) {
  case "chat.send":
    // ...
  case "tool.result":
    // ...
  case "plugin.foo":
    // ...
}
```

Thay vào đó, mỗi module tự đăng ký action mà nó sở hữu:

```ts
const unsubscribe = stream.on("chat.send", handleChatSend)
```

Một plugin hoặc module mới có thể tự đăng ký:

```ts
stream.on("plugin.my_action", async (message) => {
  await handlePluginAction(message.data)
})
```

Core router không cần biết `plugin.my_action` là gì.

### Registry theo action

Bên trong mỗi stream có thể giữ registry riêng:

```ts
type Handler = (message: StreamMessage) => void | Promise<void>

Map<string, Set<Handler>>
```

Khi emit:

```ts
stream.emit({
  action: "plugin.my_action",
  data,
})
```

stream chỉ tìm subscriber đã đăng ký cho action đó và gọi chúng.

### Có thể hỗ trợ wildcard/pattern

Nếu cần quan sát cả một nhóm action mà không sửa core:

```ts
stream.on("tool.*", handler)
stream.on("assistant.*", handler)
```

Hoặc API riêng:

```ts
stream.onPattern("tool.*", handler)
```

Pattern chỉ là routing convenience, không thay đổi semantic của action.

### Đăng ký ở cấp router

Ngoài subscriber gắn với một stream cụ thể, có thể cho phép module đăng ký factory/initializer ở cấp router để tự attach vào mọi stream mới phù hợp:

```ts
router.register((stream, context) => {
  if (context.kind !== "request") return

  stream.on("tool.result", handleToolResult)
  stream.on("assistant.delta", handleAssistantDelta)
})
```

Nhờ vậy một module mới chỉ cần import router API và đăng ký một lần. Khi stream mới được tạo, module tự attach handler của nó.

Ví dụ plugin:

```ts
export function registerMyPlugin(router: StreamRouter) {
  return router.register((stream, context) => {
    if (context.kind !== "session") return

    stream.on("my_plugin.execute", async (message) => {
      await execute(message.data)
    })
  })
}
```

Không cần sửa:

- `StreamRouter` core;
- Host core;
- Session core;
- danh sách switch-case trung tâm.

### Context của stream

Để module quyết định có nên attach hay không, stream nên có metadata/context ổn định:

```ts
type StreamContext = {
  id: string
  kind: "conversation" | "session" | "request" | string
  parentId?: string
}
```

Router có thể tạo stream như:

```ts
router.openStream({
  id: requestId,
  kind: "request",
  parentId: sessionId,
})
```

Module ngoài chỉ dựa vào `context`, không phụ thuộc implementation nội bộ của Host/Session.

### Nguyên tắc extension

1. Action namespace mở, không hard-code toàn bộ action trong core.
2. Module tự sở hữu việc register/unregister handler của nó.
3. Router chỉ route; không biết business logic của action.
4. Stream mới có thể tự động nhận các registrar đã được đăng ký ở router.
5. Việc thêm plugin/module mới không yêu cầu sửa router hoặc switch-case trung tâm.
6. Mọi registration phải trả về cleanup/unsubscribe để tránh listener leak.
7. Registration có thể giới hạn theo `StreamContext.kind` để giữ cô lập luồng.

## Luồng thực thi phải tự mô tả

Module này không chứa domain logic. Nó chỉ chứa **orchestration semantics**: cái gì được phát/chạy ngay, cái gì phải chờ, và barrier nào phải hoàn tất trước khi bước tiếp theo được phép chạy.

Không nên hard-code nhiều execution mode độc lập như:

```ts
"parallel_wait"
"sequential_wait"
"fire_and_forget"
```

vì phần lớn các mode này chỉ là tổ hợp của một số primitive nhỏ hơn.

Hai primitive quan trọng nhất:

```text
START = dispatch/chạy ngay
WAIT  = chờ một hoặc nhiều execution đã START hoàn tất
```

Ví dụ `parallel_wait` thực chất là:

```text
START render
START database
WAIT render + database
```

`sequential_wait` thực chất là:

```text
START A
WAIT A
START B
WAIT B
```

`fire_and_forget` chỉ là:

```text
START A
```

Do đó action nên có thể mang hoặc tham chiếu tới một `ExecutionPlan` tự mô tả luồng điều phối.

### ExecutionPlan

```ts
type ExecutionStep =
  | {
      op: "start"
      target: string
    }
  | {
      op: "wait"
      targets: string[]
      mode: "all" | "any"
    }

type ExecutionPlan = ExecutionStep[]
```

Ví dụ event cần đồng thời render và ghi DB, nhưng chỉ được hoàn tất sau khi cả hai xong:

```ts
const plan: ExecutionPlan = [
  { op: "start", target: "render" },
  { op: "start", target: "database" },
  { op: "wait", targets: ["render", "database"], mode: "all" },
]
```

Engine của router chỉ cần hiểu `start` và `wait`. Nó không cần biết render là gì, database là gì, hay business logic bên trong handler.

### Handler đăng ký bằng identity/group

Để plan không phụ thuộc implementation cứng, module khi đăng ký cần tự khai báo identity hoặc group:

```ts
stream.register({
  action: "message.append",
  id: "render",
  handler: renderMessage,
})

stream.register({
  action: "message.append",
  id: "database",
  handler: persistMessage,
})
```

Plan chỉ tham chiếu identity/group, không import implementation.

Nếu muốn module mới tự tham gia mà không sửa plan, dùng group:

```ts
stream.register({
  action: "message.append",
  group: "required_consumers",
  handler: persistMessage,
})
```

Plan:

```ts
[
  { op: "start", target: "group:required_consumers" },
  { op: "wait", targets: ["group:required_consumers"], mode: "all" },
]
```

Một module mới chỉ cần đăng ký vào `required_consumers`; router tự đưa nó vào cùng barrier mà không phải sửa flow core.

### Ví dụ build Session

Renderer chỉ phát request vào build stream:

```text
Renderer
   ↓
action: session.build
   ↓
Build Stream
```

Các module có thể tự đăng ký vào phase/group build config:

```text
model config      ─┐
history           ─┤
access            ─┤ START cùng lúc nếu độc lập
credential        ─┘
                    ↓
                 WAIT ALL
                    ↓
              package ready
                    ↓
               Session side
                    ↓
              build thật sự
```

Execution plan có thể mô tả:

```ts
[
  { op: "start", target: "group:session_build_inputs" },
  { op: "wait", targets: ["group:session_build_inputs"], mode: "all" },
  { op: "start", target: "session_builder" },
  { op: "wait", targets: ["session_builder"], mode: "all" },
]
```

Domain module chỉ biết cách tạo phần dữ liệu của nó. Router chỉ biết thứ tự `start/wait`.

### Flow là dữ liệu, không phải domain code

Mục tiêu cuối cùng:

```text
Action
  ├── payload
  └── execution plan / flow reference

Router
  ├── resolve registrations
  ├── START theo plan
  ├── WAIT theo plan
  └── trả trạng thái tổng hợp

Handlers
  └── chứa domain logic thật
```

Nhờ vậy chính module orchestration có thể tự mô tả và inspect được luồng thực thi: handler nào bắt đầu cùng nhau, barrier nào đang chờ, bước nào được chạy sau barrier, và action đã hoàn tất ở đâu.

## Cô lập luồng

Ví dụ:

```text
conversation-1
    ├── session-7
    │     └── request-12
    │
    └── session-8
          └── request-13
```

Message của `request-12` không được lọt sang `request-13` trừ khi có bridge rõ ràng.

Có thể hỗ trợ scope nhiều tầng:

```ts
const conversation = router.scope(conversationId)
const session = conversation.scope(sessionId)
const request = session.scope(requestId)
```

Sau đó:

```ts
request.emit("provider.delta", data)
request.on("provider.delta", handler)
```

Scope con phải kế thừa identity của scope cha nhưng vẫn có listener/lifecycle riêng.

## Luồng Host -> Session

Ví dụ khi người dùng nhấn Send:

```text
Composer
   ↓
sessionStream.emit("chat.send", data)
   ↓
Session subscriber
```

Gói dữ liệu có thể là:

```ts
{
  action: "chat.send",
  data: {
    content: string
  }
}
```

Composer chỉ phát action, không trực tiếp gọi logic Session.

## Luồng Session -> Host

Ví dụ Session stream content:

```text
Session
   ↓
requestStream.emit("assistant.delta", data)
   ↓
Host subscriber
```

Host có thể đăng ký:

```ts
requestStream.on("assistant.delta", (message) => {
  renderBuffer.push(message.data)
})
```

Session không cần biết UI sẽ render message đó thế nào.

## Tool flow

Tool cũng đi qua stream tương ứng:

```text
Tool runtime
   ↓
requestStream.emit("tool.result", data)
   ↓
Session subscriber
```

Hoặc Session phát trạng thái tool về Host:

```text
Session
   ↓
requestStream.emit("tool.started")
requestStream.emit("tool.delta")
requestStream.emit("tool.completed")
   ↓
Host
```

## Lifecycle

Stream phải có vòng đời rõ ràng.

Ví dụ request kết thúc:

```ts
requestStream.close()
```

Sau khi close:

- listener của request bị giải phóng;
- request khác không bị ảnh hưởng;
- không để registry/listener tích tụ theo thời gian;
- message mới gửi vào stream đã đóng phải fail-fast hoặc bị từ chối rõ ràng.

## Nguyên tắc

1. Không có global message bus chứa toàn bộ request.
2. Mỗi stream có listener và lifecycle riêng.
3. `action` quyết định semantic của message.
4. Router chỉ định tuyến, không chứa business logic.
5. Session không biết UI.
6. Composer không trực tiếp gọi Session logic.
7. Host và Session giao tiếp qua stream/action.
8. Request/session/conversation có thể được scope độc lập.
9. Chỉ bridge giữa hai stream khi có chủ đích rõ ràng.
10. `close()` phải giải phóng toàn bộ tài nguyên thuộc stream.

## Tên abstraction đề xuất

```text
StreamRouter
  └── Stream
       ├── emit(action, data)
       ├── on(action, handler)
       └── close()
```

Tên này phù hợp hơn `GlobalMessageBus` vì mục tiêu chính là **route message theo từng luồng cô lập**, không phải gom toàn bộ hệ thống vào một event bus chung.
