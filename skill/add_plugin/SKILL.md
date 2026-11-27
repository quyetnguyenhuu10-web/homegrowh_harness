---
name: add_plugin
description: Tạo hoặc sửa một ứng dụng extension HTTP độc lập.
---

# Extension độc lập

Đọc AGENTS.md và CONTRACT.md; xem một trong tám ứng dụng hiện có.

1. Mỗi ứng dụng sở hữu executable/entrypoint, package.json build, icon, HTML, HTTP server, nghiệp vụ và extension.toml khai báo endpoint của mình. Không tạo plugin.json, loader, schema capability hay giao thức framed RPC.
2. Bind HTTP server vào 127.0.0.1 với cổng do OS cấp. In đúng một dòng JSON startup chứa origin; log khác ghi stderr. EOF stdin yêu cầu shutdown và dọn tài nguyên; stdin không phải kênh RPC.
3. Khai báo id, entry="direct-entry.mjs", [endpoints] info/open/close và [operations.<name>] method/path. GET info trả {title,icon}; POST open trả {url,pageId}; POST close nhận {pageId}. Mọi path phải thuộc origin app.
4. Desktop sở hữu outer surface/tab/layout/active repository. Desktop gọi repository_update khi đổi hội thoại và chủ động gọi overview; hỗ trợ repositoryPath=null. Không ngầm chọn cwd. Vendor extension sở hữu các Chat child bên trong: nhận conversationId qua embed_chat, dùng API Chat Frontend độc lập để tạo URL và đóng child; không gọi Chat Backend trực tiếp để spawn, không gọi lại Desktop/manager. Không import Host hay Workspace frontend, không polling. Graph phải acyclic.
5. Build app, chạy node --test plugins/direct-entry.test.mjs và test nghiệp vụ phù hợp. Kiểm tra metadata, open/close đúng pageId, repository update/reset, overview, HTML/assets, stdin EOF và tương tác Electron thật. Không tự publish/commit/deploy nếu chưa được yêu cầu.
