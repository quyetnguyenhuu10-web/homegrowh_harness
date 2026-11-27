// Checkout composition only: obtain the existing credential in the trusted
// process, then inject it into the independent Camera Web HTTP application.
import {startCameraWeb} from "../host/camera-web/server.mjs"
try {
  let key = process.env.HH_CAMERA_VENDOR_KEY
  if (!key) {
    const {runCodexSetupAction} = await import("../plugins/codex_gateway/dist/backend/plugin.public.mjs")
    key = await runCodexSetupAction("local-key")
  }
  await startCameraWeb(key)
} catch {
  // Never print credentials or credential-owner diagnostics containing secrets.
  console.error("Không khởi động Camera Web: kiểm tra khóa Codex, bản build Codex Gateway và cổng 8787.")
  process.exitCode=1
}
