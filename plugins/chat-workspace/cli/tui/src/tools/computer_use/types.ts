import type { TuiError } from "../../error.contract.js";

type ComputerResultBase = { success: boolean; failureMessage?: string; error?: TuiError }
export type ComputerSessionPayload = ComputerResultBase & { active: boolean }

export type ComputerUsePayload = ComputerResultBase & {
  window: string; target: string; action: string
}

export type ComputerScreenshotPayload = ComputerResultBase & {
  window: string; image: { mime: string; width: number; height: number } | null
}

export type ComputerGetWindowPayload = ComputerResultBase & {
  window: string; info: {
    title: string; processId: number; className: string; x: number; y: number;
    width: number; height: number; foreground: boolean; minimized: boolean; maximized: boolean
  } | null
  elements: { index: number; name: string; controlType: number; enabled: boolean; offscreen: boolean }[]
  truncated: boolean
}

export type ComputerListElementsPayload = ComputerResultBase & {
  window: string
  elements: { index: number; name: string; controlType: number; enabled: boolean; offscreen: boolean }[]
  truncated: boolean
}

export type ComputerScanWindowsPayload = ComputerResultBase & {
  windows: { window: string; title: string; processId: number; foreground: boolean; visible: boolean }[]
}
