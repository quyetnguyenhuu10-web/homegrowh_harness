import type { FilesystemMode } from "../../../../desktop_protocol/src/protocol.public.js"
import type { ChatComposerOption } from "./types.js"

/** Composer vocabulary; backend remains owner of enforcement and persistence. */
export const filesystemPermissionOptions: readonly ChatComposerOption<FilesystemMode>[] = [
  { value: "workspace_rw_deny", label: "Chỉ trong thư mục",
    description: "Được xem và sửa tệp trong thư mục hiện tại. Không được sửa ở nơi khác." },
  { value: "workspace_rw_ask", label: "Hỏi trước khi sửa",
    description: "Được sửa trong thư mục hiện tại. Muốn sửa ở nơi khác phải hỏi bạn." },
  { value: "workspace_rw_auto", label: "Tự động cho phép",
    description: "Được sửa trong thư mục hiện tại. Tự chấp thuận yêu cầu sửa ở nơi khác." },
  { value: "workspace_ro_ask", label: "Chỉ đọc, có thể hỏi",
    description: "Chỉ được xem tệp trong thư mục hiện tại. Có thể xin phép sửa ở nơi khác." },
]

export const hostLoopbackPermissionOptions: readonly ChatComposerOption<boolean>[] = [
  { value: false, label: "Tắt", description: "Không cho phép kết nối đến dịch vụ trên máy cục bộ." },
  { value: true, label: "Cho phép", description: "Cho phép kết nối đến dịch vụ trên máy cục bộ." },
]
