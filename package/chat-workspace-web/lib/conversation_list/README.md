# @hh/conversation-list

Package npm riêng đọc danh sách hội thoại dưới thư mục database root:

```text
<root>/
  <repo>/
    <conversation_id>/
      repo.json
      conversation.db     # có thể chưa được tạo
```

`listConversations(rootPath)` trả về danh sách repo, các conversation ID
và tin nhắn `user_message` **đầu tiên** của từng hội thoại. Nếu `repo.json`
tồn tại nhưng `conversation.db` chưa tồn tại, giá trị đầu tiên là `null`.
Package đọc database bằng `node:sqlite` (read-only); không tạo database.
Các lỗi được chuẩn hóa qua `@hh/error-contract` chung của repository.

## Thiết lập và kiểm tra

```powershell
cd D:\homegrowh_harness\host\desktop\lib\conversation_list
npm install
npm run build
npm run typecheck
npm test
npm run verify
```

Yêu cầu Node.js 22.13+ và npm. Build tạo `dist/` với JavaScript ESM
và TypeScript declarations. `npm test` sử dụng Node Test Runner, không cần Bun.

## Sử dụng

```ts
import { listConversations } from "@hh/conversation-list"

const conversations = await listConversations("D:/hhdatabase")
```

Module chỉ nhận root được caller cấp, không tự đọc `conversation.toml`,
không quyết định conversation đang hoạt động và không sở hữu Session hay UI.
Package đánh dấu `private: true` để không xuất bản nhầm lên npm registry.
