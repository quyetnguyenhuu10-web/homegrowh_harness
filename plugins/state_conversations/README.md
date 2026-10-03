# state-conversations

Host-side plugin quản lý `configs/conversation.toml`. Plugin chỉ sửa state TOML;
không xóa repository thật và không xóa database thật được trỏ bởi `db_path`.

## Conversation API

1. `append_conversation(...)` — tạo mới hoàn toàn một conversation, gồm cả `sandbox.registry_mode`.
2. `append_conversation_array(conversation_id, repository)` — append repo vào mảng internal/external.
3. `insert_conversation_array(conversation_id, after_path, repository)` — chèn repo trong mảng tương ứng.
4. `delete_conversation_array(conversation_id, path, state)` — xóa repo khỏi mảng.
5. `delete_conversation(conversation_id)` — xóa cả conversation khỏi TOML.

`repository.state` chỉ chọn `internal_repo` hoặc `external_repo`; state không được
ghi thừa vào item TOML. `access = "default"` dùng `access_defauls` của conversation.

Nếu xóa conversation đang là `active_id`, plugin clear `active_id`.
`get_error()` drain hàng đợi HHError của plugin.
