import {events} from "./sse.mjs"
const $ = id => document.getElementById(id)
// Fragment never reaches the server, browser history is scrubbed immediately.
let token = location.hash.slice(1)
if (location.hash) history.replaceState(null,"",location.pathname)
const valid = /^[A-Za-z0-9_-]{32,128}$/.test(token)
$("locked").hidden = valid
$("workspace").hidden = !valid
$("unlock").addEventListener("click",()=>{
  const value = $("access-code").value.trim()
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
    $("access-error").textContent = "Mã truy cập không hợp lệ."
    return
  }
  token = value
  $("access-code").value = ""
  $("access-error").textContent = ""
  $("locked").hidden = true
  $("workspace").hidden = false
})
let draft = [], sent = [], generation = 0, active = null
let camera = null, cameraGeneration = 0, facing = "environment", captureBusy = false, importing = false, importGeneration = 0
const MAX_IMAGES = 16, MAX_BYTES = 22 * 1024 * 1024
function notice(message="") { $("notice").textContent = message }
function release(items) { for (const item of items) URL.revokeObjectURL(item.url) }
function photos(target, items, editable) {
  target.replaceChildren()
  items.forEach((item,i) => {
    const tile = document.createElement("div")
    tile.className = "photo"
    const img = document.createElement("img")
    img.src = item.url
    img.alt = "Ảnh "+(i+1)
    tile.append(img)
    if (editable) {
      const remove = document.createElement("button")
      remove.className = "remove"
      remove.type = "button"
      remove.textContent = "×"
      remove.setAttribute("aria-label","Xóa ảnh "+(i+1))
      remove.addEventListener("click",() => {
        const index = draft.indexOf(item)
        if (index >= 0) release(draft.splice(index,1))
        render()
      })
      tile.append(remove)
    }
    target.append(tile)
  })
}
function render() {
  $("draft-panel").hidden = !draft.length
  $("draft-count").textContent = draft.length+" ảnh"
  $("send").disabled = importing || !draft.length
  $("send").firstChild.textContent = "Gửi "+draft.length+" ảnh "
  $("capture-label").textContent = draft.length ? "Chụp thêm" : "Chụp ảnh"
  $("open-camera").disabled = importing || draft.length >= MAX_IMAGES
  $("choose-files").disabled = importing || draft.length >= MAX_IMAGES
  $("workspace").classList.toggle("has-content",!!draft.length || !$("result").hidden || !$("live-camera").hidden)
  photos($("draft-images"),draft,true)
  photos($("sent-images"),sent,false)
}
function stopCamera() {
  cameraGeneration++
  camera?.getTracks().forEach(track => track.stop())
  camera = null
  $("video").srcObject = null
  $("live-camera").hidden = true
  $("capture-area").hidden = false
  $("shutter").disabled = true
  render()
}
async function openCamera() {
  notice()
  if (draft.length >= MAX_IMAGES) return
  if (!navigator.mediaDevices?.getUserMedia) { $("camera-file").click(); return }
  stopCamera()
  const id = ++cameraGeneration
  $("capture-area").hidden = true
  $("live-camera").hidden = false
  render()
  try {
    const stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:facing},width:{ideal:1920},height:{ideal:2560}},audio:false})
    if (id !== cameraGeneration) { stream.getTracks().forEach(track => track.stop()); return }
    camera = stream
    $("video").srcObject = stream
    await $("video").play()
    if (id === cameraGeneration) $("shutter").disabled = false
  } catch {
    if (id !== cameraGeneration) return
    stopCamera()
    $("native-camera").hidden = false
    notice("Không mở được camera. Thử camera hệ thống hoặc cấp quyền camera.")
  }
}
function canvasBlob(source,width,height) {
  const ratio = Math.min(1,2400/Math.max(width,height))
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1,Math.round(width*ratio))
  canvas.height = Math.max(1,Math.round(height*ratio))
  const ctx = canvas.getContext("2d",{alpha:false})
  ctx.fillStyle = "#fff"
  ctx.fillRect(0,0,canvas.width,canvas.height)
  ctx.drawImage(source,0,0,canvas.width,canvas.height)
  return new Promise((resolve,reject)=>canvas.toBlob(blob => blob ? resolve(blob) : reject(Error("Không đọc được ảnh.")),"image/jpeg",.88))
}
function add(blob) {
  if (draft.length >= MAX_IMAGES || blob.size > 5*1024*1024 || draft.reduce((n,i)=>n+i.blob.size,0)+blob.size > MAX_BYTES)
    throw Error("Tối đa 16 ảnh, 5 MB/ảnh và 22 MB mỗi lần gửi.")
  draft.push({blob,url:URL.createObjectURL(blob)})
  render()
}
async function capture() {
  const video = $("video"), id = cameraGeneration
  if (captureBusy || !camera || !video.videoWidth || draft.length >= MAX_IMAGES) return
  captureBusy = true
  $("shutter").disabled = true
  try {
    const blob = await canvasBlob(video,video.videoWidth,video.videoHeight)
    if (id !== cameraGeneration) return
    add(blob)
    stopCamera()
  } catch (error) { notice(error.message) }
  finally {
    captureBusy = false
    if (id === cameraGeneration && camera) $("shutter").disabled = false
  }
}
async function importFiles(input) {
  const files = [...input.files]
  input.value = ""
  if (!files.length || importing) return
  const id = ++importGeneration
  importing = true
  render()
  notice()
  try {
    for (const file of files) {
      if (draft.length >= MAX_IMAGES) throw Error("Tối đa 16 ảnh mỗi lần gửi.")
      // Browser decode + re-encode removes metadata (including GPS) and limits dimensions.
      const image = await createImageBitmap(file)
      try {
        const blob = await canvasBlob(image,image.width,image.height)
        if (id !== importGeneration) return
        add(blob)
      }
      finally { image.close() }
    }
  } catch (error) { if (id === importGeneration) notice(error.message || "Không đọc được ảnh.") }
  finally { if (id === importGeneration) { importing = false; render() } }
}
const dataURL = blob => new Promise((resolve,reject)=>{
  const reader = new FileReader()
  reader.onload = () => resolve(reader.result)
  reader.onerror = () => reject(Error("Không đọc được ảnh."))
  reader.readAsDataURL(blob)
})
async function send() {
  if (!draft.length || importing) return
  const id = ++generation
  active?.abort()
  const abort = new AbortController()
  active = abort
  // Only one visible result, no transcript array and no persistent storage.
  release(sent)
  sent = draft
  draft = []
  const batch = sent
  $("result").hidden = false
  $("answer").textContent = ""
  $("result-status").textContent = "Đang gửi ảnh…"
  $("stop").hidden = false
  notice()
  render()
  try {
    const images = await Promise.all(batch.map(item => dataURL(item.blob)))
    if (id !== generation || abort.signal.aborted) return
    const response = await fetch("/api/infer",{method:"POST",signal:abort.signal,
      headers:{"Content-Type":"application/json","Authorization":"Bearer "+token},
      body:JSON.stringify({images})})
    if (id !== generation) return
    if (!response.ok) {
      const error = await response.json().catch(()=>({}))
      throw Error(error.error || "HTTP "+response.status)
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
      throw Error("Phản hồi không hợp lệ.")
    $("result-status").textContent = "Đang xử lý…"
    let completed = false
    for await (const event of events(response.body)) {
      if (id !== generation || abort.signal.aborted) return
      if (event.type === "delta" && typeof event.text === "string") {
        $("answer").append(document.createTextNode(event.text))
        $("result-status").textContent = "Đang trả lời…"
      } else if (event.type === "error") throw Error(event.message)
      else if (event.type === "done") { completed = true; break }
    }
    if (!completed) throw Error("Stream kết thúc trước khi hoàn tất.")
    $("result-status").textContent = $("answer").textContent ? "Hoàn tất" : "Model không trả nội dung văn bản."
  } catch(error) {
    if (id === generation) $("result-status").textContent = abort.signal.aborted ? "Đã dừng." : error.message
  } finally {
    if (id === generation) { active = null; $("stop").hidden = true }
  }
}
$("open-camera").addEventListener("click",openCamera)
$("close-camera").addEventListener("click",stopCamera)
$("flip-camera").addEventListener("click",()=>{facing=facing==="environment"?"user":"environment";void openCamera()})
$("shutter").addEventListener("click",capture)
$("choose-files").addEventListener("click",()=>$("files").click())
$("native-camera").addEventListener("click",()=>$("camera-file").click())
$("files").addEventListener("change",()=>void importFiles($("files")))
$("camera-file").addEventListener("change",()=>void importFiles($("camera-file")))
$("clear-draft").addEventListener("click",()=>{importGeneration++;importing=false;release(draft);draft=[];notice();render()})
$("send").addEventListener("click",send)
$("stop").addEventListener("click",()=>{
  generation++
  active?.abort();active=null
  $("stop").hidden=true
  $("result-status").textContent="Đã dừng."
})
window.addEventListener("pagehide",()=>{
  generation++
  importGeneration++;importing=false
  active?.abort(); active=null
  stopCamera()
  release(draft); release(sent); draft=[]; sent=[]
  $("answer").textContent="";$("result-status").textContent="";$("result").hidden=true
  render()
})
render()
