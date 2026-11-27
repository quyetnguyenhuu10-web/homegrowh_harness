# Google Antigravity — Homegrowh Harness extension

Extension Antigravity **độc lập**. 9Router chỉ được dùng để đối chiếu tài liệu
giao thức và endpoint; không cần cài, chạy hay kết nối tới 9Router.

## Kiến trúc

| Thành phần | Owner |
| --- | --- |
| `direct-entry.mjs` | Tiến trình HTTP độc lập: `/info`, `/open`, API nghiệp vụ `/models` |
| `src/auth.ts` | Google OAuth, account vault AES-GCM + Windows DPAPI |
| `src/plugin.public.ts` | Dịch vụ tài khoản, quota, đồng bộ authorization với Rust Vendor; adapter TypeScript inference chỉ dành cho mock tests |
| `src/schema.ts` | Primitive làm sạch JSON Schema cho Antigravity |
| `src/ui/embedded.public.ts` | Panel quản lý tài khoản và điều phối UI hội thoại |
| `src/ui/embedded.navigation.support_public.ts` | Giao diện danh sách hội thoại do Chat Workspace quản lý |
| `dist/` | JavaScript được build từ TypeScript, không chỉnh sửa trực tiếp |

Session V2, tool execution, persistence và Chat Workspace tiếp tục do Harness
sở hữu như với extension Codex. Extension giữ OAuth, vault, lựa chọn tài khoản
và quota. Rust Vendor dùng chung cổng 20128 với Codex, endpoint inference
`/v1/antigravity/responses`. Extension không mở listener inference.

## Dùng trong app

1. Chạy `npm --prefix plugins/antigravity run build` nếu đang phát triển từ source.
2. Mở Google Antigravity từ Right Panel của Homegrowh Harness.
3. Mở panel → **+ Thêm tài khoản** để mở Google OAuth; nếu trình duyệt không
   tự mở, dùng URL được hiển thị trong panel.
4. OAuth xong, nhấn **Làm mới** và **Chọn tài khoản** muốn dùng. **Bỏ chọn**
   giữ nguyên đăng nhập đã lưu; **Chọn lại tài khoản** đồng bộ lại Vendor.
5. Chọn model có prefix `antigravity/` trong Chat Workspace.

Host tự cấp secret inference cho Native từ Credential Manager theo
`runtimev2.toml` và key cục bộ được bảo vệ bằng DPAPI CurrentUser. Không
cần 9Router, Google API key hoặc sửa `configs/settings.toml` thủ công.

Tài khoản đăng nhập **không tự động được chọn**. Launcher khởi chạy Rust Vendor
trước extension. Khi đăng ký model, extension khôi phục lựa chọn đã lưu và
đồng bộ thông tin xác thực. Cấu hình `HH_VENDOR_URL` dùng chung với Codex
(mặc định `http://127.0.0.1:20128`, HTTPS khi chạy từ xa) và
`HH_VENDOR_CONTROL_GRANT` riêng, khác khóa Native. Extension gửi
`PUT /v1/antigravity/native-auth` với SHA-256 của khóa Native, sau đó gửi
`PUT /v1/antigravity/authorization` với access token, account ID, expiry và
project ID (hoặc null); khi bỏ chọn gửi DELETE. Refresh token và vault giữ
cục bộ. Refresh OAuth theo hạn token bằng timer một lần; quota UI vẫn đọc
tài khoản đã chọn mỗi 60 giây. Nếu Vendor được khởi động lại riêng, chọn lại
tài khoản để đăng ký lại verifier và authorization.

Khi một request đang chạy, Vendor giữ nguyên authorization đã nhận cho request
đó. Không tự đổi tài khoản khi gặp lỗi quota.

## Build và kiểm thử

```powershell
npm --prefix plugins/antigravity run typecheck
npm --prefix plugins/antigravity run build
npm --prefix plugins/antigravity test
```

Source là `.ts`; build output là `dist/*.js`. Node 24 và esbuild là dependency
đã khai báo của extension, không dùng Bun, không cài thêm router.

## Tool output dạng text

Adapter giữ `functionResponse.id/name` để ghép đúng tool call theo giao thức
Gemini. Với output string, `functionResponse.response` chỉ chứa metadata
`{ output_location: "following_text_part" }`; part `text` ngay sau đó chứa nguyên
văn output. Nội dung không bị lồng vào `{ result: "..." }`, không JSON.parse,
không thêm nhãn hoặc diễn giải thành công/thất bại. Các output song song được
xếp theo cặp response/text trong cùng lượt user. Xuống dòng thật, CRLF, Unicode
và literal `\\n` được giữ nguyên, kể cả sau JSON wire round-trip. Output không
phải string vẫn dùng structured response như trước.

Đây là thay đổi projection sang vendor, không đổi manifest, public API hoặc
lịch sử gốc của Session. Cách upstream cuối cùng render/tokenize các part vẫn
thuộc vendor; cần kiểm tra model thực tế sau deploy.

## Giới hạn

- Chỉ hỗ trợ Windows DPAPI CurrentUser cho persistent credential.
- Upstream là Google Cloud Code Assist / Antigravity OAuth, **không phải API
  Gemini công khai**. Việc đăng nhập, quyền model, quota và điều kiện sử dụng
  phụ thuộc Google và có thể thay đổi.
- Google có thể không trả project Code Assist. Extension báo lỗi và không
  tự thực hiện onboarding/ghi thay đổi lên tài khoản Google.
- Model IDs là snapshot theo giao thức tham khảo; các bài test chỉ dùng mock
  upstream. Phải thử thực tế với tài khoản có quyền mới xác nhận model hoạt động.
- Chưa triển khai video/audio, image generation hay web search hosted tool.
  Không tự động loại bỏ tool/định dạng không hỗ trợ — trả lỗi validation.
# OAuth client configuration

Configure a Google OAuth client that you are authorized to use. Supply both
`ANTIGRAVITY_OAUTH_CLIENT_ID` and `ANTIGRAVITY_OAUTH_CLIENT_SECRET`, or create
`oauth.local.json` in the Antigravity data directory (default
`~/.homegrowh/antigravity`) or the local extension checkout:

```json
{
  "clientId": "your-client-id",
  "clientSecret": "your-client-secret"
}
```

The local JSON file is gitignored and must not be bundled or committed.
Login and OAuth token refresh require the external configuration.
