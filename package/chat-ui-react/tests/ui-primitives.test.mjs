import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Icon, PersonalizationIcon } from '../dist/presentation/icons.js'
import { Icon as PublicIcon } from '../dist/presentation/icons.public.js'
import { Icon as SharedIcon, lucideIconNodes } from '../dist/presentation/icons.shared_leaf.js'
import { lucideIconNodes as OriginalIconNodes } from '../dist/presentation/lucide_icon_nodes.js'
import { useCopyFeedback } from '../dist/presentation/copy_feedback.js'
import { useCopyFeedback as SharedCopyFeedback } from '../dist/presentation/copy_feedback.shared_leaf.js'
import { inlineTypographyNames, readInlineTypography, readInlinePixelSize,
  readInlineOptionalFontSize } from '../dist/presentation/inline_typography.js'
import { inlineTypographyNames as SharedNames, readInlineTypography as SharedReader } from '../dist/presentation/inline_typography.shared_leaf.js'
import { runningSweepPlaybackRate, finishSweepPlaybackRate, remainingSweepMs } from '../dist/presentation/chat_container/sweep_velocity.js'
import { runningSweepPlaybackRate as SharedRunningSweep } from '../dist/presentation/chat_container/sweep_velocity.shared_leaf.js'

test('icon API keeps the exact original SVG nodes and runtime component identity', () => {
  assert.equal(Icon, SharedIcon)
  assert.equal(Icon, PublicIcon)
  assert.equal(lucideIconNodes, OriginalIconNodes)
  assert.equal(Object.keys(lucideIconNodes).length, 51)
  assert.equal(renderToStaticMarkup(createElement(Icon, { name: 'copy', size: 15, className: 'probe' })),
    '<svg class="probe" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>')
  assert.match(renderToStaticMarkup(createElement(PersonalizationIcon, {})), /<circle cx="13" cy="7" r="2"/)
})

test('shared per-button hook and CSS readers keep compatibility exports and fallback', () => {
  assert.equal(useCopyFeedback, SharedCopyFeedback)
  assert.equal(inlineTypographyNames, SharedNames)
  assert.equal(readInlineTypography, SharedReader)
  assert.equal(readInlineTypography(null, '--unconfigured', 'original'), 'original')
  assert.equal(readInlinePixelSize(null, '--unconfigured', 14), 14)
  assert.equal(readInlineOptionalFontSize(null, '--unconfigured'), undefined)
})

test('thinking and tool status share the same sweep math and compatibility export', () => {
  assert.equal(runningSweepPlaybackRate, SharedRunningSweep)
  const geometry = { width: 160, band: 20, durationMs: 1200, visibleFraction: 0.5 }
  assert.equal(runningSweepPlaybackRate(geometry), 0.25)
  assert.ok(Math.abs(finishSweepPlaybackRate(geometry) - 600 / 550) < 1e-12)
  assert.equal(remainingSweepMs(300, 1200, 0.5, 0.5), 600)
})

test('SDK root façade exposes the exact publicly owned menu/tool implementations', () => {
  // The SDK's browser-facing Public modules import stylesheets, so do not load
  // them through Node's bare ESM loader. The installed SDK/consumer tests already
  // bundle these CSS imports; Bun also supports this direct source-identity check.
  const result = spawnSync('bun', ['-e', `
    import { menuItems as internalMenu } from './dist/presentation/chat_container/menu_data.js'
    import { menuItems as publicMenu } from './dist/presentation/chat_container/container.public.js'
    import { sessionPermissionsTool as internalPermissions } from './dist/presentation/tools/session_permissions/render_session_permissions.js'
    import { sessionPermissionsTool as publicPermissions } from './dist/presentation/chat_container/container.public.js'
    import { menuItems as sdkMenu, sessionPermissionsTool as sdkPermissions } from './dist/presentation/index.js'
    if (internalMenu !== publicMenu || sdkMenu !== internalMenu
      || internalPermissions !== publicPermissions || sdkPermissions !== internalPermissions)
      throw Error('Public SDK function identity changed')
    process.stdout.write('facade-identity-ok')
    process.exit(0)
  `], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30000, windowsHide: true })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  assert.match(result.stdout, /facade-identity-ok/)
})
