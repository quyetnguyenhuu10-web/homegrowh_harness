/** @jsxImportSource @opentui/solid */

import type { SelectRenderable, TextareaRenderable, TextRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"

import type { AccessApi, AccessOption } from "./lib/access-api.js"
import type { ConversationApi } from "./lib/conversation-api.js"
import type { CredentialApi, CredentialProvider } from "./lib/credential-api.js"
import { bannerError, bannerNotice, copyBanner, StatusBanner, type BannerNotice } from "./error-banner.js"
import { subscribeNotice } from "./notice-bus.js"
import type { MenuApi, MenuOption, MenuTarget } from "./lib/menu-api.js"
import type { ModelApi, ModelOption } from "./lib/model-api.js"
import { ChatView } from "./chat-view.js"
import type { ChatApi } from "./chat-api.js"
import type { SendApi } from "./send-api.js"

const LOGO_LINES = (await Bun.file(new URL("./logo", import.meta.url)).text())
  .split(/\r?\n/)
  .map((line) => line.trimEnd())

const LOGO = LOGO_LINES.join("\n").trimEnd()
const LOGO_WIDTH = Math.max(...LOGO_LINES.map((line) => line.length))

type MenuKind = "root" | MenuTarget
const ENTER_SESSION = "__enter_session__"

type CredentialAttempt = {
  credential_signature: string
  success: boolean
}

export function Home(props: {
  access: AccessApi
  conversation: ConversationApi
  credential: CredentialApi
  menu: MenuApi
  model: ModelApi
  chat: ChatApi
  send: SendApi
}) {
  const dimensions = useTerminalDimensions()
  const [menuKind, setMenuKind] = createSignal<MenuKind | null>(null)
  const [menuOptions, setMenuOptions] = createSignal<MenuOption[]>([])
  const [accessOptions, setAccessOptions] = createSignal<AccessOption[]>([])
  const [modelOptions, setModelOptions] = createSignal<ModelOption[]>([])
  const [activeBanner, setActiveBanner] = createSignal<BannerNotice | null>(null)
  const [bannerCopied, setBannerCopied] = createSignal(false)
  const [setupActive, setSetupActive] = createSignal(true)
  const [credentialProviders, setCredentialProviders] = createSignal<CredentialProvider[]>([])
  const [selectedCredential, setSelectedCredential] = createSignal("")
  const [setupKeyLength, setSetupKeyLength] = createSignal(0)
  const [credentialAttempts, setCredentialAttempts] = createSignal<CredentialAttempt[]>([])
  const repository = props.conversation.currentConversation().repository
  const [selectedAccess, setSelectedAccess] = createSignal<string | null>(
    repository && repository.access !== "pending" ? repository.access : null,
  )
  const [selectedModel, setSelectedModel] = createSignal<ModelOption | null>(null)
  const [contextRevision, setContextRevision] = createSignal(0)
  const errorBannerWidth = createMemo(() => Math.max(44, Math.min(100, dimensions().width - 6)))
  const composerWidth = createMemo(() => Math.max(50, Math.min(110, dimensions().width - 6)))
  const composerTextWidth = createMemo(() => Math.max(1, composerWidth() - 5))
  const contextWindow = createMemo(() => {
    contextRevision()
    return props.chat.workspace.contextWindow
  })
  const sessionInfo = createMemo(() => {
    const model = selectedModel()
    const context = contextWindow()
    return `Model: ${model?.name ?? model?.model_id ?? "-"} · Access: ${selectedAccess() ?? "-"} · Context ${context ? `${String(context.used)}/${String(context.limit)}` : "-/-"}`
  })
  let nextErrorId = 1
  let errorTimer: ReturnType<typeof setTimeout> | undefined
  let textarea: TextareaRenderable | undefined
  let sessionInfoText: TextRenderable | undefined
  let menu: SelectRenderable | undefined
  let setupProviderMenu: SelectRenderable | undefined
  let setupKeyTextarea: TextareaRenderable | undefined
  let pendingModelId: string | undefined
  let pendingAccess: AccessOption | undefined
  let flushingSettings: Promise<void> | undefined

  const reportBanner = (event: unknown) => {
    const normalized = bannerError(event)
    setActiveBanner(bannerNotice(normalized, nextErrorId++))
    setBannerCopied(false)
    if (errorTimer !== undefined) clearTimeout(errorTimer)
    errorTimer = setTimeout(() => {
      setActiveBanner(null)
      setBannerCopied(false)
      errorTimer = undefined
    }, 10_000)
  }

  const reportError = (error: unknown) => reportBanner(error)
  const unsubscribeNotice = subscribeNotice(reportError)
  const unsubscribeContext = props.chat.workspace.subscribe((id) => {
    if (id !== "$context") return
    setContextRevision(value => value + 1)
    if (sessionInfoText && !sessionInfoText.isDestroyed) sessionInfoText.content = sessionInfo()
  })

  props.access.setErrorHandler(reportError)
  props.conversation.setErrorHandler(reportError)
  props.credential.setErrorHandler(reportError)
  props.menu.setErrorHandler(reportError)
  props.model.setErrorHandler(reportError)
  props.send.setErrorHandler(reportError)
  props.chat.setErrorHandler(reportError)

  const copyActiveBanner = async () => {
    const current = activeBanner()
    if (!current) return
    setBannerCopied(await copyBanner(current))
  }

  const confirmCredential = async (providerId = selectedCredential()) => {
    const rawKey = setupKeyTextarea?.plainText ?? ""
    if (rawKey.trim().length === 0) {
      reportBanner({
        source: "host_cli",
        operation: "credential_setup",
        type: "warning",
        message: "Vui lòng nhập API key.",
        data: [],
        causes: [],
      })
      return
    }
    if (!providerId || !setupKeyTextarea) return
    const provider = credentialProviders().find((entry) => entry.id === providerId)
    if (!provider) return
    const key = Buffer.from(rawKey, "utf8")
    setupKeyTextarea.setText("")
    setSetupKeyLength(0)
    try {
      const resolved = await props.credential.confirm(providerId, key)
      setCredentialAttempts((history) => [
        ...history,
        { credential_signature: resolved.credential_signature, success: true },
      ])
      reportBanner(resolved.event)
    } catch {
      setCredentialAttempts((history) => [
        ...history,
        { credential_signature: provider.credential_signature, success: false },
      ])
      key.fill(0)
    }
  }

  const enterSession = () => {
    const attempts = credentialAttempts()
    if (attempts.length === 0) {
      reportBanner({
        source: "host_cli",
        operation: "credential_setup",
        type: "warning",
        message: "Bạn chưa xác nhận API key lần nào.",
        data: [{ attempts: 0, successful_attempts: 0 }],
        causes: [],
      })
      return
    }
    const successfulAttempts = attempts.filter((attempt) => attempt.success).length
    if (successfulAttempts === 0) {
      reportBanner({
        source: "host_cli",
        operation: "credential_setup",
        type: "warning",
        message: "API key chưa được xác nhận thành công. Vui lòng kiểm tra và thử lại.",
        data: [{ attempts: attempts.length, successful_attempts: 0 }],
        causes: [],
      })
      return
    }
    setupKeyTextarea?.setText("")
    setSetupKeyLength(0)
    setSetupActive(false)
    queueMicrotask(() => textarea?.focus())
  }

  onMount(() => {
    void props.model.activeModel().then(setSelectedModel).catch(() => {})
    void props.credential.listProviders().then((providers) => {
      setCredentialProviders(providers)
      if (providers.length > 0) {
        setSelectedCredential(providers[0]!.id)
      }
    }).catch(() => {})
  })

  const hideMenu = () => {
    setMenuKind(null)
  }

  const openRootMenu = async (expectedText?: string) => {
    try {
      const next = await props.menu.listMenu()
      if (expectedText !== undefined && textarea?.plainText !== expectedText) return
      setMenuOptions(next)
      setMenuKind("root")
    } catch {
      hideMenu()
    }
  }

  const openAccessMenu = async (expectedText?: string) => {
    try {
      const next = await props.access.listAccess()
      if (expectedText !== undefined && textarea?.plainText !== expectedText) return
      setAccessOptions(next)
      setMenuKind("access")
    } catch {
      hideMenu()
    }
  }

  const openModelMenu = async (expectedText?: string) => {
    try {
      const next = await props.model.listModels()
      if (expectedText !== undefined && textarea?.plainText !== expectedText) return
      setModelOptions(next)
      setMenuKind("model")
    } catch {
      hideMenu()
    }
  }

  const openTarget = (target: MenuTarget, expectedText?: string) => {
    if (target === "access") void openAccessMenu(expectedText)
    else if (target === "model") void openModelMenu(expectedText)
    else hideMenu()
  }

  const flushPendingSettings = () => {
    if (flushingSettings) return flushingSettings
    const task = Promise.resolve().then(async () => {
      const modelId = pendingModelId
      const access = pendingAccess
      pendingModelId = undefined
      pendingAccess = undefined

      if (modelId !== undefined) {
        try { await props.model.setActiveModel(modelId) }
        catch (cause) {
          if (pendingModelId === undefined) pendingModelId = modelId
          if (access !== undefined && pendingAccess === undefined) pendingAccess = access
          throw cause
        }
      }
      if (access !== undefined) {
        try { await props.conversation.setAccess(access) }
        catch (cause) {
          if (pendingAccess === undefined) pendingAccess = access
          throw cause
        }
      }
    })
    flushingSettings = task
    void task.then(
      () => { if (flushingSettings === task) flushingSettings = undefined },
      () => { if (flushingSettings === task) flushingSettings = undefined },
    )
    return task
  }

  const syncMenuFromTextarea = async () => {
    const text = textarea?.plainText ?? ""
    if (text === "/") {
      await openRootMenu(text)
      return
    }
    if (!text.startsWith("/")) {
      hideMenu()
      return
    }

    try {
      const options = await props.menu.listMenu()
      if (textarea?.plainText !== text) return
      setMenuOptions(options)
      const command = options.find((option) => option.command === text)
      if (command) openTarget(command.target, text)
      else hideMenu()
    } catch {
      hideMenu()
    }
  }

  const selectMenuOption = async (_index: number, option: { value?: unknown } | null) => {
    if (!option || typeof option.value !== "string") return
    if (menuKind() === "root") {
      const selected = menuOptions().find((item) => item.id === option.value)
      if (selected?.target === "cancel") {
        hideMenu()
        textarea?.setText("")
        try { await props.chat.cancel() } catch (cause) { reportError(cause) }
        await flushPendingSettings()
      } else if (selected) openTarget(selected.target)
      return
    }
    if (menuKind() === "model") {
      const selected = modelOptions().find(model => model.model_id === option.value) ?? null
      if (props.chat.isActive()) {
        pendingModelId = option.value
        setSelectedModel(selected)
      } else try {
        await props.model.setActiveModel(option.value)
        setSelectedModel(selected)
      } catch { return }
    } else if (menuKind() === "access") {
      const selected = accessOptions().find((item) => item.id === option.value)
      if (!selected) return
      if (props.chat.isActive()) {
        pendingAccess = selected
        setSelectedAccess(selected.id)
      } else try {
        await props.conversation.setAccess(selected)
        setSelectedAccess(selected.id)
      } catch { return }
    }
    hideMenu()
  }

  const send = async () => {
    const input = textarea?.plainText ?? ""
    const command = input.trim()
    if (command.length === 0) return
    textarea?.setText("")
    hideMenu()
    if (command === "/cancel") {
      try { await props.chat.cancel() } catch (cause) { reportError(cause) }
      try { await flushPendingSettings() } catch {}
      return
    }
    try {
      await props.chat.cancel()
      await flushPendingSettings()
      await props.chat.send(input)
    } catch (cause) {
      reportError(cause)
      return
    }
    try { await flushPendingSettings() } catch {}
  }

  useKeyboard((event) => {
    if (setupActive()) {
      if (event.name === "up") {
        event.preventDefault()
        setupProviderMenu?.moveUp()
        return
      }
      if (event.name === "down") {
        event.preventDefault()
        setupProviderMenu?.moveDown()
        return
      }
      if (event.name === "return" || event.name === "kpenter" || event.name === "linefeed") {
        event.preventDefault()
        const selected = setupProviderMenu?.getSelectedOption()?.value
        if (selected === ENTER_SESSION) {
          enterSession()
        } else if (typeof selected === "string") {
          setSelectedCredential(selected)
          void confirmCredential(selected)
        }
        return
      }
      return
    }
    if (event.name === "escape") {
      event.preventDefault()
      if (menuKind() !== null) hideMenu()
      return
    }
    if (menuKind() === null) return
    if (event.name === "up") {
      event.preventDefault()
      menu?.moveUp()
      return
    }
    if (event.name === "down") {
      event.preventDefault()
      menu?.moveDown()
      return
    }
    if (event.name === "return" || event.name === "kpenter" || event.name === "linefeed") {
      event.preventDefault()
      menu?.selectCurrent()
    }
  })

  onCleanup(() => {
    unsubscribeNotice()
    unsubscribeContext()
    if (errorTimer !== undefined) clearTimeout(errorTimer)
    props.access.setErrorHandler(() => {})
    props.conversation.setErrorHandler(() => {})
    props.credential.setErrorHandler(() => {})
    props.menu.setErrorHandler(() => {})
    props.model.setErrorHandler(() => {})
    props.send.setErrorHandler(() => {})
    props.chat.setErrorHandler(() => {})
  })

  return (
    <box
      width="100%"
      height="100%"
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      backgroundColor="#0b0d10"
    >
      <Show when={activeBanner()}>
        {(notice) => (
          <StatusBanner
            notice={notice()}
            width={errorBannerWidth()}
            copied={bannerCopied()}
            onCopy={() => { void copyActiveBanner() }}
          />
        )}
      </Show>

      <Show when={setupActive()}>
      <box width={LOGO_WIDTH} flexShrink={0}>
        <text fg="#f0f1f2" wrapMode="none">{LOGO}</text>
      </box>
      </Show>
      <Show when={!setupActive()}><ChatView chat={props.chat} report={reportError} /></Show>

      <box width="100%" height={2} flexShrink={0} />

      <Show when={setupActive()} fallback={
      <box width={composerWidth()} flexShrink={0} flexDirection="column">
        <Show when={menuKind() !== null}>
          <box width="100%" backgroundColor="#15181d" paddingLeft={1} paddingRight={1} paddingBottom={1}>
            <select
              ref={(value: SelectRenderable) => { menu = value }}
              height={Math.min(10, Math.max(3, (
                menuKind() === "root"
                  ? menuOptions().length
                  : menuKind() === "access" ? accessOptions().length : modelOptions().length
              ) * 2))}
              options={menuKind() === "root"
                ? menuOptions().map((option) => ({
                    name: option.command,
                    description: option.description,
                    value: option.id,
                  }))
                : menuKind() === "access" ? accessOptions().map((option) => ({
                    name: option.id,
                    description: option.description,
                    value: option.id,
                  }))
                : modelOptions().map((model) => ({
                    name: model.name,
                    description: `${model.provider} · ${model.model_id}`,
                    value: model.model_id,
                  }))}
              backgroundColor="#15181d"
              focusedBackgroundColor="#15181d"
              textColor="#f0f1f2"
              selectedTextColor="#f0f1f2"
              selectedBackgroundColor="#191d23"
              descriptionColor="#777d87"
              selectedDescriptionColor="#777d87"
              onSelect={(index, option) => { void selectMenuOption(index, option) }}
            />
          </box>
        </Show>

        <box width="100%" height={6} flexShrink={0} flexDirection="row">
          <box width={1} height="100%" backgroundColor="#7c86ff" />
          <box
            flexGrow={1}
            height="100%"
            backgroundColor="#15181d"
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            paddingBottom={1}
          >
            <textarea
              ref={(value: TextareaRenderable) => { textarea = value; value.focus() }}
              width={composerTextWidth()}
              height={3}
              wrapMode="char"
              keyBindings={[
                { name: "return", action: "submit" },
                { name: "kpenter", action: "submit" },
                { name: "linefeed", action: "submit" },
                { name: "return", shift: true, action: "newline" },
                { name: "kpenter", shift: true, action: "newline" },
              ]}
              textColor="#f0f1f2"
              focusedTextColor="#f0f1f2"
              backgroundColor="#15181d"
              focusedBackgroundColor="#15181d"
              cursorColor="#f0f1f2"
              placeholder="Nhập tin nhắn..."
              onContentChange={() => {
                void syncMenuFromTextarea()
              }}
              onKeyDown={(event) => {
                if (event.name === "escape") {
                  event.preventDefault()
                  if (menuKind() !== null) hideMenu()
                  return
                }
                if (!event.shift && (event.name === "return" || event.name === "kpenter" || event.name === "linefeed")) {
                  event.preventDefault()
                  void send()
                }
              }}
              onSubmit={() => {
                void send()
              }}
              focused
            />
            <text ref={(value: TextRenderable) => { sessionInfoText = value }} fg="#777d87" wrapMode="none">{sessionInfo()}</text>
          </box>
        </box>
      </box>
      }>
        <box width={75} flexShrink={0} flexDirection="column" backgroundColor="#15181d" padding={1}>
          <text fg="#f0f1f2">Session setup</text>
          <box height={1} />
          <text fg="#777d87">Provider / credential signature</text>
          <select
            ref={(value: SelectRenderable) => { setupProviderMenu = value }}
            height={Math.min(10, Math.max(4, (credentialProviders().length + 1) * 2))}
            options={[
              ...credentialProviders().map((provider) => ({
                name: provider.provider,
                description: provider.credential_signature,
                value: provider.id,
              })),
              {
                name: "Vào phiên",
                description: "Thoát setup và mở cuộc trò chuyện",
                value: ENTER_SESSION,
              },
            ]}
            focused={false}
            backgroundColor="#15181d"
            focusedBackgroundColor="#15181d"
            textColor="#f0f1f2"
            selectedTextColor="#f0f1f2"
            selectedBackgroundColor="#191d23"
            descriptionColor="#777d87"
            selectedDescriptionColor="#777d87"
            onChange={(_index, option) => {
              if (option && typeof option.value === "string") {
                if (option.value !== ENTER_SESSION) setSelectedCredential(option.value)
              }
            }}
            onSelect={(_index, option) => {
              if (option && typeof option.value === "string") {
                if (option.value === ENTER_SESSION) {
                  enterSession()
                  return
                }
                setSelectedCredential(option.value)
              }
            }}
          />

          <box height={1} />
          <text fg="#777d87">API key {setupKeyLength() > 0 ? `· ${"•".repeat(Math.min(setupKeyLength(), 48))}` : ""}</text>
          <box
            width="100%"
            height={3}
            border
            borderStyle="single"
            borderColor="#7c86ff"
            backgroundColor="#191d23"
            paddingLeft={1}
            paddingRight={1}
          >
            <textarea
              ref={(value: TextareaRenderable) => { setupKeyTextarea = value }}
              width="100%"
              height={1}
              wrapMode="char"
              textColor="#191d23"
              focusedTextColor="#191d23"
              backgroundColor="#191d23"
              focusedBackgroundColor="#191d23"
              cursorColor="#7c86ff"
              placeholder=""
              focused
              onContentChange={() => {
                setSetupKeyLength(setupKeyTextarea?.plainText.length ?? 0)
              }}
            />
          </box>

          <box height={1} />
          <text fg="#777d87">↑/↓ chọn provider · Enter xác nhận · chọn “Vào phiên” rồi Enter để vào</text>

        </box>
      </Show>
    </box>
  )
}
