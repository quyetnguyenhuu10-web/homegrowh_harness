import type { DesktopUpdateStatus as UpdateStatus } from "./desktop_update.contract.js"
import type { HostLanguageOwner, HostLanguage } from "./language_owner.contract.js"
import type { ProtocolError as HHError } from "@hh/desktop-protocol/types"

type DesktopUpdateStatus = UpdateStatus<HHError>

const translations = {
  vi: {
    title: "Cập nhật Homegrowh Harness", downloadingTitle: "Đang tải bản cập nhật",
    installingTitle: "Đang cài đặt bản cập nhật", buttonTitle: "Kiểm tra cập nhật Harness",
    version: "Phiên bản", unavailable: "Chỉ hỗ trợ bản đã cài đặt.",
    checking: "Đang kiểm tra GitHub Releases…", current: "Bạn đang dùng phiên bản mới nhất.",
    check_unavailable: "Chưa thể kiểm tra bản cập nhật mới. Bản đã cài không bị ảnh hưởng.",
    rateLimited: "GitHub đang giới hạn số lần kiểm tra phiên bản. Bản đã cài vẫn hoạt động bình thường; hãy thử kiểm tra lại sau.",
    available: "Có bản cập nhật mới. Tải xuống để cập nhật.",
    downloading: "Ứng dụng sẽ đóng sau khi tải xong và tự mở lại khi cài đặt hoàn tất.",
    verifying: "Đang xác minh tệp tải xuống bằng SHA-256…",
    ready: "Đã xác minh. Sẵn sàng cài đặt.",
    installing: "Ứng dụng đang đóng để mở trình cài đặt NSIS. Dữ liệu cá nhân được giữ nguyên.",
    error: "Cập nhật thất bại", retry: "Thử lại", check: "Kiểm tra lại",
    download: "Tải xuống và cập nhật", install: "Cập nhật và khởi động lại",
    verifyingLabel: "Xác minh…", installingLabel: "Chuẩn bị…", progress: "Tiến độ tải bản cập nhật",
    close: "Đóng cập nhật",
    technicalDetails: "Chi tiết lỗi (HHError)", copyError: "Sao chép JSON lỗi",
    copiedError: "Đã sao chép",
  },
  en: {
    title: "Update Homegrowh Harness", downloadingTitle: "Downloading update",
    installingTitle: "Installing update", buttonTitle: "Check for Harness updates",
    version: "Version", unavailable: "Updates are available only for installed releases.",
    checking: "Checking GitHub Releases…", current: "You're running the latest version.",
    check_unavailable: "Couldn't check for new updates. Your installed version is unaffected.",
    rateLimited: "GitHub has temporarily limited version checks. Your installed version still works; please check again later.",
    available: "A new version is available. Download it to update.",
    downloading: "The app will close after downloading and restart when installation finishes.",
    verifying: "Verifying the download using SHA-256…",
    ready: "Verified. Ready to install.",
    installing: "The app is closing to show the NSIS installer. Your personal data will be preserved.",
    error: "Update failed", retry: "Try again", check: "Check again",
    download: "Download and update", install: "Update and restart",
    verifyingLabel: "Verifying…", installingLabel: "Preparing…", progress: "Update download progress",
    close: "Close update",
    technicalDetails: "Error details (HHError)", copyError: "Copy error JSON",
    copiedError: "Copied",
  },
} as const

export function desktopUpdateText(language: HostLanguage) { return translations[language] }

export function desktopUpdateMessage(language: HostLanguage, status: DesktopUpdateStatus): string {
  const text = desktopUpdateText(language)
  if (status.phase === "check_unavailable") return status.reason === "rate_limit"
    ? text.rateLimited : text.check_unavailable
  if (status.phase === "error") {
    return status.error ? `${text.error}: ${status.error.message}` : text.error
  }
  return text[status.phase]
}

type UpdateAction = "status" | "check" | "download" | "install"

/** Host-owned update button: physically on the Home rail, outside React's rail portal. */
export function installDesktopUpdateViewOwner(deps: {
  normalizeError(cause: unknown, context: { source: string; operation: string; data?: unknown[] }): HHError
  invoke(action: UpdateAction): Promise<DesktopUpdateStatus>
  language: HostLanguageOwner
  copyDiagnostic(json: string): Promise<void>
  /** Native child window owns presentation above all live WebContentsViews. */
  presentNativeOverlay(open: boolean, html: string): Promise<void>
}) {
  const normalize_error = deps.normalizeError
  const button = document.getElementById("hh-host-update-button") as HTMLButtonElement
  const popup = document.getElementById("hh-host-update-popup") as HTMLElement
  const message = document.getElementById("hh-host-update-message") as HTMLElement
  const version = document.getElementById("hh-host-update-version") as HTMLElement
  const action = document.getElementById("hh-host-update-action") as HTMLButtonElement
  const close = document.getElementById("hh-host-update-close") as HTMLButtonElement
  const progress = document.getElementById("hh-host-update-progress") as HTMLElement
  const track = document.getElementById("hh-host-update-progress-track") as HTMLElement
  const fill = document.getElementById("hh-host-update-progress-fill") as HTMLElement
  const progressLabel = document.getElementById("hh-host-update-progress-label") as HTMLElement
  const errorDetails = document.getElementById("hh-host-update-error-details") as HTMLDetailsElement
  const errorSummary = document.getElementById("hh-host-update-error-summary") as HTMLElement
  const errorJson = document.getElementById("hh-host-update-error-json") as HTMLElement
  const errorCopy = document.getElementById("hh-host-update-error-copy") as HTMLButtonElement
  const heading = popup.querySelector<HTMLElement>(".hh-host-update-title span")
  if (!button || !popup || !message || !version || !action || !close ||
    !progress || !track || !fill || !progressLabel || !heading ||
    !errorDetails || !errorSummary || !errorJson || !errorCopy)
    throw new Error("Host update controls are not allocated")
  const shell = document.getElementById("hh-host-shell")
  if (!shell) throw new Error("Host shell is not allocated for the update popup")
  // The workspace is only the LEFT allocation. Native chat views paint over
  // Host DOM, so this hidden source of update state is presented in a native
  // child window instead of covering or hiding either live chat renderer.
  shell.append(popup)
  let requestedOpen = false
  let disposed = false
  const present = () => {
    void deps.presentNativeOverlay(requestedOpen, requestedOpen ? popup.innerHTML : "")
      .catch(cause => { button.title = normalize_error(cause,
        { source:"app_update_ui", operation:"present_native_overlay" }).message })
  }
  const setPopupOpen = (open: boolean) => {
    if (requestedOpen === open) return
    requestedOpen = open
    present()
  }
  let current: DesktopUpdateStatus = { phase: "checking", currentVersion: "", message: "Đang kiểm tra…" }
  let working = false
  const render = (next: DesktopUpdateStatus) => {
    if (disposed) return
    current = next
    const language = deps.language.current()
    const copy = desktopUpdateText(language)
    const loading = next.phase === "downloading" || next.phase === "verifying" || next.phase === "installing"
    heading.textContent = next.phase === "installing" ? copy.installingTitle
      : next.phase === "downloading" || next.phase === "verifying" ? copy.downloadingTitle : copy.title
    popup.setAttribute("aria-label", heading.textContent)
    button.dataset.updatePhase = next.phase
    button.title = next.phase === "available" || next.phase === "ready"
      ? `${copy.title} ${next.latestVersion}` : copy.buttonTitle
    button.setAttribute("aria-label", button.title)
    message.textContent = desktopUpdateMessage(language, next)
    errorDetails.hidden = !next.error
    errorSummary.textContent = copy.technicalDetails
    errorCopy.textContent = copy.copyError
    errorJson.textContent = next.error ? JSON.stringify(next.error, null, 2) : ""
    if (!next.error) errorDetails.open = false
    version.textContent = next.latestVersion
      ? `${copy.version} ${next.currentVersion} → ${next.latestVersion}`
      : `${copy.version}: ${next.currentVersion}`
    const showProgress = ["downloading", "verifying", "ready", "installing"].includes(next.phase)
    const indeterminate = next.phase === "verifying" || next.phase === "installing"
    progress.hidden = !showProgress
    track.setAttribute("aria-label", copy.progress)
    track.dataset.indeterminate = String(indeterminate)
    const percent = Math.max(0, Math.min(100, next.progress ?? 0))
    fill.style.width = `${percent}%`
    if (indeterminate) {
      track.removeAttribute("aria-valuenow")
      progressLabel.textContent = next.phase === "verifying" ? copy.verifyingLabel : copy.installingLabel
    } else {
      track.setAttribute("aria-valuenow", String(percent))
      progressLabel.textContent = `${percent}%`
    }
    action.textContent = next.phase === "available" ? copy.download
      : next.phase === "ready" ? copy.install
      : next.phase === "error" ? copy.retry : copy.check
    action.hidden = loading
    close.hidden = loading
    close.setAttribute("aria-label", copy.close)
    action.disabled = working || ["unavailable", "checking", "downloading", "verifying", "installing"].includes(next.phase)
    const isBusy = ["checking", "downloading", "verifying", "installing"].includes(next.phase)
    close.disabled = next.phase === "installing"
    button.setAttribute("aria-busy", String(isBusy))
    if (next.phase === "downloading" || next.phase === "verifying" || next.phase === "installing")
      setPopupOpen(true)
    else if (requestedOpen) present()
  }
  const perform = async (selected: UpdateAction) => {
    if (working) return
    working = true
    action.disabled = true
    try {
      const next = await deps.invoke(selected)
      render(next)
    } catch (cause) {
      const error = normalize_error(cause, { source: "app_update_ui", operation: selected,
        data: [{ current_version: current.currentVersion }] })
      render({ phase: selected === "check" || selected === "status" ? "check_unavailable" : "error",
        currentVersion: current.currentVersion, message: error.message, error })
    } finally {
      working = false
      render(current)
    }
  }
  const onButton = () => {
    setPopupOpen(!requestedOpen)
  }
  const onClose = () => {
    if (current.phase === "installing") return
    setPopupOpen(false); button.focus()
  }
  const onAction = () => {
    if (current.phase === "available") void perform("download")
    else if (current.phase === "ready") void perform("install")
    else void perform("check")
  }
  const onCopyDiagnostic = () => {
    if (!current.error) return
    void deps.copyDiagnostic(JSON.stringify(current.error, null, 2))
      .then(() => { errorCopy.textContent = desktopUpdateText(deps.language.current()).copiedError })
      .catch(cause => { errorCopy.title = normalize_error(cause,
        { source: "app_update_ui", operation: "copy_diagnostics" }).message })
  }
  button.addEventListener("click", onButton)
  close.addEventListener("click", onClose)
  action.addEventListener("click", onAction)
  errorCopy.addEventListener("click", onCopyDiagnostic)
  popup.addEventListener("keydown", event => { if (event.key === "Escape") onClose() })
  const onNativeAction = (event: Event) => {
    const type = (event as CustomEvent<unknown>).detail
    if (type === "close") onClose()
    else if (type === "action") onAction()
    else if (type === "copy") onCopyDiagnostic()
  }
  window.addEventListener("hh:update-native-action", onNativeAction)
  const cadence = setInterval(() => {
    if (!working && current.phase !== "ready" && current.phase !== "downloading" &&
      current.phase !== "verifying" &&
      current.phase !== "installing") void perform("check")
  }, 6 * 60 * 60 * 1000)
  const unsubscribeLanguage = deps.language.subscribe(() => render(current))
  void perform("check")
  return {
    status: render,
    dispose() {
      disposed = true
      setPopupOpen(false)
      clearInterval(cadence)
      unsubscribeLanguage()
      button.removeEventListener("click", onButton)
      close.removeEventListener("click", onClose)
      action.removeEventListener("click", onAction)
      errorCopy.removeEventListener("click", onCopyDiagnostic)
      window.removeEventListener("hh:update-native-action", onNativeAction)
    },
  }
}
