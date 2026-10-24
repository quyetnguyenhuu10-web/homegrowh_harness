import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { connectSetup, connectionState, disconnectSetup } from "./setup-connection.mjs";
import { promptPasteDialog } from "./paste-dialog.mjs";
import { readSecretFromClipboard } from "./clipboard-secret.mjs";

export const usage = `Homegrowh ChatGPT Web setup

Kết nối backend + MCP Tunnel:
  node plugins/chatgpt-web/src/setup-cli.mjs connect TUNNEL_ID
  (Windows: tự mở hộp thoại dán API key được che.)
  node plugins/chatgpt-web/src/setup-cli.mjs connect TUNNEL_ID --paste-dialog
  (Chủ động mở hộp thoại trên Windows; hỗ trợ Ctrl+V / nút Dán.)
  node plugins/chatgpt-web/src/setup-cli.mjs connect TUNNEL_ID --terminal-input
  (Dùng Terminal tương tác khi không thể hiển thị hộp thoại Windows.)
  node plugins/chatgpt-web/src/setup-cli.mjs connect TUNNEL_ID --from-clipboard
  (Windows: sao chép API key, chạy lệnh; không cần hộp thoại hay dán vào Terminal.)

Kiểm tra / ngắt kết nối:
  node plugins/chatgpt-web/src/setup-cli.mjs status
  node plugins/chatgpt-web/src/setup-cli.mjs disconnect

Nếu đã lưu API key bằng lib/secrets (hh/chatgpt_web), nhấn Enter
ở lời nhắc API key để sử dụng khóa cũ. Không viết API key trực
tiếp vào lệnh, file TOML, hoặc lịch sử shell.`;

export async function promptHidden(label, {
  input = process.stdin, output = process.stdout,
} = {}) {
  if (!input.isTTY)
    throw Error("Để nhập API key an toàn, hãy chạy lệnh trong Terminal tương tác.");
  // Suppress readline's terminal echo (including pasted text). Do not write
  // the secret to the output stream, command arguments, or diagnostic logs.
  const muted = new Writable({ write(_part, _encoding, done) { done(); } });
  const rl = createInterface({ input, output: muted, terminal: true });
  output.write(label);
  try {
    return await new Promise((done, fail) => {
      rl.once("SIGINT", () => fail(Error("Đã hủy nhập API key.")));
      rl.question("", done);
    });
  } finally {
    rl.close();
    output.write("\n");
  }
}

export async function executeSetupCommand(args, {
  connect = connectSetup,
  disconnect = disconnectSetup,
  status = connectionState,
  askSecret = promptHidden,
  askPasteDialog = promptPasteDialog,
  readClipboard = readSecretFromClipboard,
  platform = process.platform,
  output = process.stdout,
} = {}) {
  const [action, tunnelId, ...rest] = args;
  if (!action || action === "--help" || action === "help") {
    output.write(usage + "\n");
    return;
  }
  if (action === "status" && !tunnelId) {
    const state = await status();
    output.write(state.connected
      ? "MCP Tunnel: đã kết nối, healthy/ready.\n"
      : "MCP Tunnel: chưa kết nối.\n");
    output.write(state.hasKey
      ? "API key: đã lưu trong lib/secrets (hh/chatgpt_web).\n"
      : "API key: chưa lưu.\n");
    return;
  }
  if (action === "disconnect" && !tunnelId) {
    const state = await disconnect();
    output.write(state.message + "\n");
    return;
  }
  const pasteDialog = rest.length === 1 && rest[0] === "--paste-dialog";
  const terminalInput = rest.length === 1 && rest[0] === "--terminal-input";
  const fromClipboard = rest.length === 1 && rest[0] === "--from-clipboard";
  if (action !== "connect" || (rest.length && !pasteDialog && !terminalInput && !fromClipboard) ||
      !/^tunnel_[a-f0-9]{32}$/.test(tunnelId ?? ""))
    throw Error("Lệnh hoặc Tunnel ID không hợp lệ.\n" + usage);
  const useDialog = (pasteDialog || (platform === "win32" && !terminalInput && !fromClipboard));
  if (useDialog && platform !== "win32")
    throw Error("Hộp thoại API key chỉ hỗ trợ Windows; hãy bỏ --paste-dialog.");
  if (fromClipboard && platform !== "win32")
    throw Error("--from-clipboard chỉ hỗ trợ Windows.");
  output.write("Tunnel ID: đã nhận qua tham số lệnh.\n");
  output.write(fromClipboard
    ? "Đang đọc API key từ clipboard Windows; không mở hộp thoại và không in khóa ra màn hình.\n"
    : useDialog
    ? "API key: mở hộp thoại Windows; dán bằng Ctrl+V hoặc nút Dán. Khóa không hiển thị.\n"
    : "API key: dán khóa ở dòng kế tiếp; nội dung nhập được ẩn.\n");
  const apiKey = (fromClipboard
    ? await readClipboard()
    : useDialog
    ? await askPasteDialog()
    : await askSecret("OpenAI API key (Enter nếu đã lưu): ")).trim();
  const result = await connect({ tunnelId, apiKey });
  output.write(result.message + "\n");
  output.write("Trạng thái MCP Tunnel: " + (result.connected ? "ĐÃ KẾT NỐI" : "CHƯA KẾT NỐI") + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  executeSetupCommand(process.argv.slice(2)).catch(error => {
    // Never include caller input or the credential value in failure output.
    const message = typeof error?.message === "string"
      ? error.message : "Không hoàn thành kết nối.";
    process.stderr.write(message + "\n");
    process.exitCode = 1;
  });
}
