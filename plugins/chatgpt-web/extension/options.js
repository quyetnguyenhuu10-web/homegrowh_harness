const status = document.querySelector("#status");
async function refresh() {
  status.textContent = "Đang tìm Homegrowh trên cổng mặc định 20133…";
  const reply = await chrome.runtime.sendMessage({ type: "bridge-check" })
    .catch(error => ({ error: error.message }));
  status.textContent = reply?.ok
    ? "Đã ghép nối tự động với Homegrowh Control API."
    : "Chưa kết nối: " + (reply?.error ?? "Backend chưa sẵn sàng")
      + ". Hãy chạy Homegrowh provider rồi thử lại.";
}
document.querySelector("#inspect").addEventListener("click", async () => {
  const reply = await chrome.runtime.sendMessage({ type: "bridge-diagnostics" })
    .catch(error => ({ error: error.message }));
  const tasks = Object.entries(reply?.tasks ?? {});
  status.textContent = !reply?.ok ? "Không đọc được trạng thái: " + (reply.error ?? "Unknown")
    : tasks.length ? tasks.map(([id, item]) =>
      `Yêu cầu ${id.slice(0, 8)}: ${item.watching ? "đang theo dõi" : "chưa theo dõi"}; ${item.error ?? "không có lỗi"}`).join("\n")
      : "Không có lượt đang theo dõi.";
});
document.querySelector("#check").addEventListener("click", () => { void refresh(); });
void refresh();
