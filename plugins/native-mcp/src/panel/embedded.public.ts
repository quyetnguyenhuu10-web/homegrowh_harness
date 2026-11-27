type Repo = { id: string; name: string; path: string }
type Snapshot = { activeId: string | null; repositories: Repo[]; runtime: { connected: boolean; nativeMcpRunning?: boolean; installed?: boolean; chatgptWebRunning?: boolean; managedByExtension?: boolean } }
type Mount = { runtimeId: string; assetBase?: string }
declare global { interface Window { hostViewRegistry: { register(value: { extensionId: string; viewIds: string[]; switchLifecycle: string; mount(context: Mount): () => void }): void } } }
const contribution: Parameters<Window["hostViewRegistry"]["register"]>[0] = {
  extensionId: "native-mcp", viewIds: ["native-mcp.manager"], switchLifecycle: "retain",
  mount({ runtimeId, assetBase }) {
    const outlet = document.getElementById(runtimeId)
    if (!outlet || !assetBase) throw new Error("Native MCP outlet or asset origin is missing")
    const root = document.createElement("section"); root.className = "nmcp"; root.setAttribute("aria-label", "Quản lý Native MCP")
    root.innerHTML = `<header class="nmcp-heading"><div><div class="nmcp-eyebrow">EXTENSION · NATIVE SANDBOX</div><h2>Native MCP</h2><p>Kết nối công cụ native với ChatGPT qua tunnel hiện có.</p></div><span class="nmcp-badge" role="status">Đang tải…</span></header>
      <section class="nmcp-connection"><div><strong class="nmcp-state">Đang kiểm tra kết nối</strong><p class="nmcp-detail">Không tự bật khi mở panel.</p></div><div class="nmcp-actions"><button type="button" class="nmcp-refresh">Làm mới</button><button type="button" class="nmcp-toggle primary" disabled>Bật kết nối</button></div></section>
      <div class="nmcp-error" role="alert" hidden><strong>Thao tác chưa hoàn tất</strong><p></p><details><summary>Chi tiết lỗi</summary><pre></pre></details><button type="button">Đóng thông báo</button></div>
      <div class="nmcp-success" role="status" aria-live="polite"></div>
      <section><div class="nmcp-section-heading"><h3>Repository</h3><span class="nmcp-count"></span></div><p class="nmcp-muted">Chỉ một repo hoạt động trên tunnel. Tắt kết nối trước khi chuyển hoặc xóa repo đang dùng.</p><div class="nmcp-repos"></div></section>
      <form class="nmcp-add"><h3>Thêm repository</h3><label>Tên hiển thị<input name="name" maxlength="120" required placeholder="Ví dụ: Website công ty" autocomplete="off"></label><label>Đường dẫn thư mục<input name="path" required placeholder="D:\\projects\\my-repo" autocomplete="off" spellcheck="false"></label><button class="primary" type="submit">＋ Thêm repo</button><p class="nmcp-muted">Chỉ thêm vào danh sách Native MCP. Không di chuyển, sửa hay xóa dữ liệu trong thư mục.</p></form>
      <footer>Quyền sandbox và MCP downstream giữ nguyên từ cấu hình hiện có. Không có chức năng thay đổi quyền.</footer>`
    outlet.append(root)
    const query = <T extends Element>(selector: string) => root.querySelector<T>(selector)!
    const badge = query<HTMLElement>(".nmcp-badge"), stateText = query<HTMLElement>(".nmcp-state"), detail = query<HTMLElement>(".nmcp-detail")
    const toggle = query<HTMLButtonElement>(".nmcp-toggle"), repos = query<HTMLElement>(".nmcp-repos"), form = query<HTMLFormElement>(".nmcp-add")
    const errorBox = query<HTMLElement>(".nmcp-error"), success = query<HTMLElement>(".nmcp-success")
    let snapshot: Snapshot | undefined, busy = false, disposed = false
    const abort = new AbortController()
    function render() {
      const running = snapshot?.runtime.nativeMcpRunning === true || snapshot?.runtime.connected === true
      root.querySelectorAll<HTMLButtonElement>("button").forEach(button => { button.disabled = busy })
      toggle.disabled = busy || !snapshot || (!running && !snapshot.activeId)
      toggle.textContent = running ? "Tắt kết nối" : "Bật kết nối"
      toggle.classList.toggle("danger", running)
      badge.textContent = busy ? "Đang xử lý…" : !snapshot ? "Chưa xác định" : snapshot.runtime.connected ? "Đã kết nối" : running ? "Chưa sẵn sàng" : "Đã tắt"
      badge.dataset.connected = String(snapshot?.runtime.connected === true)
      const active = snapshot?.repositories.find(repo => repo.id === snapshot?.activeId)
      stateText.textContent = active?.name ?? "Chưa chọn repository"
      detail.textContent = snapshot?.runtime.installed === false ? "Chưa tìm thấy tunnel-client. Kiểm tra cài đặt tunnel trước khi bật." : snapshot?.runtime.chatgptWebRunning ? "ChatGPT Web đang giữ tunnel. Bật Native MCP sẽ chuyển kết nối sang extension này." : running && !snapshot?.runtime.managedByExtension ? "Kết nối đang chạy từ bên ngoài extension. Tắt rồi bật lại để áp dụng repo đang chọn." : active?.path ?? "Thêm một thư mục để bắt đầu."
      query<HTMLElement>(".nmcp-count").textContent = `${snapshot?.repositories.length ?? 0} repo`
      repos.replaceChildren()
      for (const repo of snapshot?.repositories ?? []) {
        const selected = repo.id === snapshot?.activeId
        const card = document.createElement("article"); card.className = "nmcp-repo"; card.dataset.active = String(selected)
        const info = document.createElement("div"), title = document.createElement("strong"), path = document.createElement("code")
        title.textContent = repo.name; path.textContent = repo.path; info.append(title, path)
        const actions = document.createElement("div"); actions.className = "nmcp-actions"
        const choose = document.createElement("button"); choose.type = "button"; choose.textContent = selected ? "✓ Đang dùng" : "Dùng repo này"; choose.disabled = busy || running || selected
        choose.onclick = () => { void command("select", { id: repo.id }, "Đã chọn repository.") }
        const remove = document.createElement("button"); remove.type = "button"; remove.className = "nmcp-remove"; remove.textContent = "Xóa"; remove.setAttribute("aria-label", "Xóa " + repo.name + " khỏi danh sách")
        remove.disabled = busy || (selected && running); remove.onclick = () => {
          if (window.confirm(`Xóa “${repo.name}” khỏi danh sách Native MCP?\nDữ liệu trong thư mục không bị xóa.`)) void command("remove", { id: repo.id }, "Đã xóa repo khỏi danh sách.")
        }
        actions.append(choose, remove); card.append(info, actions); repos.append(card)
      }
      if (!snapshot?.repositories.length) { const empty = document.createElement("p"); empty.className = "nmcp-empty"; empty.textContent = "Chưa có repository. Thêm repo ở bên dưới."; repos.append(empty) }
    }
    async function command(action: string, input: Record<string, unknown> = {}, message = "") {
      if (busy || disposed) return false
      busy = true; success.textContent = ""; errorBox.hidden = true; render()
      try {
        const response = await fetch(new URL("command", assetBase), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, input }), signal: abort.signal })
        const result = await response.json()
        if (!response.ok || result.error) throw result.error ?? new Error(`HTTP ${response.status}`)
        if (disposed) return false
        snapshot = result.value; success.textContent = message
        return true
      } catch (cause) {
        if (!disposed) {
          errorBox.hidden = false
          errorBox.querySelector("p")!.textContent = cause && typeof cause === "object" && "message" in cause ? String(cause.message) : "Không thể hoàn tất thao tác. Vui lòng làm mới trạng thái."
          errorBox.querySelector("pre")!.textContent = JSON.stringify(cause, null, 2)
          // Do not continue using stale connection state after a failed command.
          snapshot = undefined
        }
        return false
      } finally { busy = false; if (!disposed) render() }
    }
    toggle.onclick = () => {
      if (snapshot?.runtime.nativeMcpRunning || snapshot?.runtime.connected) void command("disable", {}, "Đã tắt Native MCP.")
      else void command("enable", {}, "Native MCP đã kết nối với repository đang chọn.")
    }
    query<HTMLButtonElement>(".nmcp-refresh").onclick = () => { void command("status") }
    errorBox.querySelector("button")!.onclick = () => { errorBox.hidden = true }
    form.onsubmit = event => {
      event.preventDefault()
      const values = new FormData(form)
      void command("add", { name: String(values.get("name") ?? ""), path: String(values.get("path") ?? "") }, "Đã thêm repository.").then(ok => { if (ok && !disposed) form.reset(); return undefined })
    }
    void command("status")
    return () => { disposed = true; abort.abort(); root.remove() }
  },
}
if (document.body?.hasAttribute("data-hh-direct")) {
  const dispose = contribution.mount({runtimeId:"hh-extension-view",assetBase:new URL("./",location.href).href});
  window.addEventListener("pagehide",dispose,{once:true});
} else window.hostViewRegistry?.register(contribution)

export {}
