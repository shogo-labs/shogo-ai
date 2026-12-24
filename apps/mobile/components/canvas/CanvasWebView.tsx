// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * CanvasWebView — Canvas v2 renderer.
 *
 * Loads the canvas-runtime SPA shell inside a WebView (native) or iframe (web).
 * The iframe handles its own same-origin SSE for live reload via canvas-bridge.js;
 * this parent only relays theme messages and forwards canvas actions / errors
 * back to the agent over HTTP.
 */

import { useCallback, useEffect, useRef, useMemo, useState } from 'react'
import { Platform, View, StyleSheet, Text, TouchableOpacity } from 'react-native'
import { useCanvasThemeOptional } from './CanvasThemeContext'
import { useAccentColors } from '../../contexts/accent-theme'
import { withAlpha } from '../../lib/accent-themes'
import type { CanvasThemeVariant } from './canvas-themes'
import { canvasDocumentUrl } from '../../lib/preview-gate'
import { agentFetch } from '../../lib/agent-fetch'
import { nativeSessionCookie } from '../../lib/auth-client'
import { Spinner } from '@/components/ui/spinner'
import { usePostHogSafe } from '../../contexts/posthog'
import { trackEvent } from '../../lib/analytics'
import { buildTelemetry } from '../../lib/build-telemetry'

interface CanvasCapabilities {
  supportsTheme: boolean
}

/** Recent user-interaction breadcrumb captured by canvas-bridge.js. */
export interface CanvasErrorAction {
  ts: number
  kind: string
  target?: string
  route?: string
}

export interface CanvasErrorContext {
  /** Iframe's current `pathname + search + hash` when the error fired. */
  route?: string
  /** Last ~10 user actions in the iframe, oldest first. */
  recentActions?: CanvasErrorAction[]
}

interface CanvasWebViewProps {
  agentUrl: string | null
  /** Direct runtime URL for the canvas iframe. When set, the iframe loads from
   *  here so fetch('/api/...') resolves same-origin — no proxy needed. */
  canvasBaseUrl?: string | null
  /** Tokenized preview URL (`?__preview_token=`). Native WebView has no
   *  Studio cookies, so it must load this instead of the bare canvas origin. */
  previewUrl?: string | null
  onCanvasError?: (
    phase: 'compile' | 'runtime',
    error: string,
    context?: CanvasErrorContext,
  ) => void
  onCanvasCapabilities?: (caps: CanvasCapabilities) => void
  /** Incremented externally to force the iframe to reload. */
  refreshKey?: number
  /** The project being previewed, for `build_succeeded` / `build_failed`. */
  projectId?: string | null
}

function postCanvasError(
  agentUrl: string,
  payload: {
    phase: string
    error: string
    route?: string
    recentActions?: CanvasErrorAction[]
  },
) {
  agentFetch(`${agentUrl}/agent/canvas/error`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {})
}

/**
 * The accent hook hands back `rgb(r, g, b)`, which React Native styles cannot
 * take an alpha on. Only the RGB channels are read back out, so the bar's
 * button tints stay anchored to whatever foreground the accent chose.
 */

// ---------------------------------------------------------------------------
// CanvasWebView — public component
// ---------------------------------------------------------------------------

export function CanvasWebView({ agentUrl, canvasBaseUrl, previewUrl, onCanvasError, onCanvasCapabilities, refreshKey, projectId }: CanvasWebViewProps) {
  const posthog = usePostHogSafe()

  const handleBuildSucceeded = useCallback(() => {
    if (!projectId) return
    const build = buildTelemetry.succeeded(projectId)
    if (build) trackEvent(posthog, build.event, build.properties)
  }, [posthog, projectId])

  const handleCanvasError = useCallback(
    (phase: 'compile' | 'runtime', error: string, context?: CanvasErrorContext) => {
      if (projectId) {
        const build = buildTelemetry.failed(projectId, phase, error)
        if (build) trackEvent(posthog, build.event, build.properties)
      }
      onCanvasError?.(phase, error, context)
    },
    [onCanvasError, posthog, projectId],
  )

  const canvasUrl = canvasDocumentUrl({
    canvasBaseUrl,
    agentUrl,
    previewUrl,
    native: Platform.OS !== 'web',
  })
  const canvasTheme = useCanvasThemeOptional()

  const themeMessage = useMemo(() => {
    if (!canvasTheme) return null
    const vars = canvasTheme.resolvedIsDark
      ? canvasTheme.activePreset.dark
      : canvasTheme.activePreset.light
    return {
      type: 'canvas-theme' as const,
      variables: vars,
      isDark: canvasTheme.resolvedIsDark,
    }
  }, [canvasTheme?.activePreset, canvasTheme?.resolvedIsDark])

  if (!canvasUrl || !agentUrl) {
    return (
      <View style={styles.container}>
        <View style={styles.placeholder} />
      </View>
    )
  }

  if (Platform.OS === 'web') {
    return <CanvasIframe key={refreshKey} url={canvasUrl} agentUrl={agentUrl} themeMessage={themeMessage} onCanvasError={handleCanvasError} onCanvasCapabilities={onCanvasCapabilities} onBuildSucceeded={handleBuildSucceeded} />
  }

  return <CanvasNativeWebView key={refreshKey} url={canvasUrl} agentUrl={agentUrl} themeMessage={themeMessage} onCanvasError={handleCanvasError} onCanvasCapabilities={onCanvasCapabilities} onBuildSucceeded={handleBuildSucceeded} />
}

// ---------------------------------------------------------------------------
// Web — iframe + postMessage bridge
// ---------------------------------------------------------------------------

/**
 * How long after the iframe's `load` event to keep waiting for the bridge's
 * `canvas-ready` handshake before showing the document anyway.
 *
 * `canvas-ready` is posted by `canvas-bridge.js`, a deferred classic script
 * the runtime injects into the preview HTML. Deferred scripts run *before*
 * `load`, so in the healthy case the handshake has already arrived by the
 * time `load` fires and this timer never matters. If it hasn't, the bridge
 * is missing or broken (e.g. the runtime served its `canvas-bridge.js
 * missing` stub — the Desktop compiled-binary regression, Sept 2026) and
 * waiting longer can never succeed: the document is fully loaded, so we
 * reveal it rather than spin on "Loading preview…" forever. The small grace
 * covers a bridge that posts asynchronously on slow machines.
 */
export const CANVAS_READY_GRACE_AFTER_LOAD_MS = 1_500

interface ThemeMessage {
  type: 'canvas-theme'
  variables: CanvasThemeVariant
  isDark: boolean
}

/**
 * Tells the in-document bridge that we draw the "Update available" bar
 * ourselves, as a row above the preview — so it must not draw its own
 * overlay over the user's app.
 */
export const CANVAS_HOST_UPDATE_BAR_MESSAGE = { type: 'canvas-host', updateBar: true } as const

interface BridgeProps {
  url: string
  agentUrl: string
  themeMessage: ThemeMessage | null
  onCanvasError?: (
    phase: 'compile' | 'runtime',
    error: string,
    context?: CanvasErrorContext,
  ) => void
  onCanvasCapabilities?: (caps: CanvasCapabilities) => void
  /** A rebuild produced new output (`canvas-update-available`). */
  onBuildSucceeded?: () => void
}

function CanvasIframe({ url, agentUrl, themeMessage, onCanvasError, onCanvasCapabilities, onBuildSucceeded }: BridgeProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const readyRef = useRef(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ phase: string; message: string } | null>(null)
  const [refreshCount, setRefreshCount] = useState(0)
  // A rebuild produced new output and the bridge told us so. We show the bar
  // here (above the iframe, in normal layout) so it never covers the preview.
  const [updateAvailable, setUpdateAvailable] = useState(false)
  // Pending "document loaded but no canvas-ready yet" fallback timer.
  const loadFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearLoadFallback = useCallback(() => {
    if (loadFallbackTimerRef.current) {
      clearTimeout(loadFallbackTimerRef.current)
      loadFallbackTimerRef.current = null
    }
  }, [])

  const sendToIframe = useCallback((msg: unknown) => {
    iframeRef.current?.contentWindow?.postMessage(msg, '*')
  }, [])

  // Reload is handled inside the iframe itself (main.tsx listens to the SSE
  // stream on the same origin, avoiding cross-origin issues entirely).

  // Send theme when it changes
  useEffect(() => {
    if (themeMessage && readyRef.current) sendToIframe(themeMessage)
  }, [themeMessage, sendToIframe])

  // Reset loading state when refreshKey changes (external reload trigger)
  useEffect(() => {
    setLoading(true)
    setError(null)
    clearLoadFallback()
  }, [refreshCount, clearLoadFallback])

  useEffect(() => clearLoadFallback, [clearLoadFallback])

  // The document finished loading. Normally `canvas-ready` has already
  // arrived (the bridge is a deferred script, which runs before `load`). If
  // it hasn't, give it a short grace and then reveal the document anyway —
  // a missing/broken bridge must degrade to "no theme sync", not to an
  // overlay that hides a perfectly good preview forever.
  const handleIframeLoad = useCallback(() => {
    if (readyRef.current) return
    clearLoadFallback()
    loadFallbackTimerRef.current = setTimeout(() => {
      loadFallbackTimerRef.current = null
      if (readyRef.current) return
      console.warn(
        '[canvas] iframe loaded but canvas-ready never arrived — showing the document without the bridge handshake',
      )
      setLoading(false)
    }, CANVAS_READY_GRACE_AFTER_LOAD_MS)
  }, [clearLoadFallback])

  // Listen for messages from the iframe
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      const msg = e.data
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'canvas-ready') {
        readyRef.current = true
        clearLoadFallback()
        setLoading(false)
        // The document just (re)loaded, so any "update available" bar it was
        // showing is stale — and the fresh bridge needs to know we draw the
        // bar ourselves before its first rebuild event.
        setUpdateAvailable(false)
        sendToIframe(CANVAS_HOST_UPDATE_BAR_MESSAGE)
        if (themeMessage) sendToIframe(themeMessage)
      } else if (msg.type === 'canvas-update-available') {
        setUpdateAvailable(true)
        onBuildSucceeded?.()
      } else if (msg.type === 'canvas-capabilities') {
        onCanvasCapabilities?.({ supportsTheme: !!msg.supportsTheme })
      } else if (msg.type === 'canvas-error') {
        const route = typeof msg.route === 'string' ? (msg.route as string) : undefined
        const recentActions = Array.isArray(msg.recentActions)
          ? (msg.recentActions as CanvasErrorAction[])
          : undefined
        const errorMsg = msg.error as string
        postCanvasError(agentUrl, {
          phase: msg.phase as string,
          error: errorMsg,
          route,
          recentActions,
        })
        setError({ phase: msg.phase as string, message: errorMsg })
        onCanvasError?.(
          msg.phase as 'compile' | 'runtime',
          errorMsg,
          { route, recentActions },
        )
      }
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [agentUrl, sendToIframe, themeMessage, onCanvasError, onCanvasCapabilities, onBuildSucceeded, clearLoadFallback])

  const handleRetry = useCallback(() => {
    setError(null)
    setLoading(true)
    readyRef.current = false
    clearLoadFallback()
    setRefreshCount((c) => c + 1)
  }, [clearLoadFallback])

  const handleUpdateRefresh = useCallback(() => {
    setUpdateAvailable(false)
    sendToIframe({ type: 'canvas-reload' })
  }, [sendToIframe])

  return (
    <View style={styles.container}>
      {updateAvailable && (
        <CanvasUpdateBar
          testID="canvas-update-bar"
          onRefresh={handleUpdateRefresh}
          onDismiss={() => setUpdateAvailable(false)}
        />
      )}
      <View style={styles.previewPane}>
        {loading && !error && (
          <View style={styles.loadingOverlay}>
            <Spinner tone="muted" size="large" />
            <Text style={styles.loadingText}>Loading preview…</Text>
          </View>
        )}
        {error && (
          <View style={styles.errorOverlay}>
            <Text style={styles.errorIcon}>⚠️</Text>
            <Text style={styles.errorTitle}>
              {error.phase === 'compile' ? 'Build Error' : 'Runtime Error'}
            </Text>
            <Text style={styles.errorMessage} numberOfLines={4}>
              {error.message}
            </Text>
            <TouchableOpacity style={styles.retryButton} onPress={handleRetry}>
              <Text style={styles.retryButtonText}>Retry</Text>
            </TouchableOpacity>
          </View>
        )}
        <iframe
          ref={iframeRef}
          src={`${url}${url.includes('?') ? '&' : '?'}_v=${refreshCount}`}
          data-testid="canvas-preview-iframe"
          title="Project preview"
          onLoad={handleIframeLoad}
          style={{
            width: '100%',
            height: '100%',
            border: 'none',
            backgroundColor: 'transparent',
            opacity: loading || error ? 0 : 1,
          } as any}
          allow="clipboard-write; clipboard-read; microphone; camera; display-capture; autoplay; fullscreen; geolocation; midi; encrypted-media; accelerometer; gyroscope; magnetometer; xr-spatial-tracking"
        />
      </View>
    </View>
  )
}

/**
 * "Update available" bar, styled like the app's own UpdateBanner: a slim
 * full-width accent row with a Refresh button and a dismiss ×. It sits in
 * normal layout ABOVE the preview, so a rebuild never covers the app.
 */
function CanvasUpdateBar({
  onRefresh,
  onDismiss,
  testID,
}: {
  onRefresh: () => void
  onDismiss: () => void
  testID?: string
}) {
  const accent = useAccentColors()
  return (
    <View testID={testID} style={{ ...styles.updateBar, backgroundColor: accent.primary }}>
      <Text style={{ ...styles.updateBarText, color: accent.primaryForeground }}>Update available</Text>
      <TouchableOpacity
        testID="canvas-update-refresh"
        onPress={onRefresh}
        style={{ ...styles.updateBarButton, backgroundColor: withAlpha(accent.primaryForeground, 0.2) }}
      >
        <Text style={{ ...styles.updateBarButtonText, color: accent.primaryForeground }}>Refresh</Text>
      </TouchableOpacity>
      <TouchableOpacity
        testID="canvas-update-dismiss"
        onPress={onDismiss}
        style={styles.updateBarDismiss}
        accessibilityLabel="Dismiss update"
      >
        <Text style={{ ...styles.updateBarDismissText, color: accent.primaryForeground }}>×</Text>
      </TouchableOpacity>
    </View>
  )
}

// ---------------------------------------------------------------------------
// Native — react-native-webview + postMessage bridge
// ---------------------------------------------------------------------------

/**
 * canvas-bridge.js only posts `canvas-ready` when it is inside an iframe
 * (`window.parent !== window`). WKWebView is a top-level document, so that
 * handshake never runs. Forward iframe-style postMessages to React Native
 * and emit ready once the document is a top-level WebView page.
 */
export const NATIVE_CANVAS_MESSAGE_BRIDGE = `
(function () {
  function publish(payload) {
    try {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
    } catch (_err) {}
  }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'canvas-ready' || data.type === 'canvas-error' || data.type === 'canvas-capabilities' || data.type === 'canvas-update-available') {
      publish(data);
    }
  });
  // React Native draws the "Update available" bar above the WebView, so the
  // bridge must not draw its own over the page. The flag covers the bridge
  // having already run; the message covers one that runs later.
  try { window.__shogoCanvasHostDrawsUpdateBar = true; } catch (_err) {}
  try {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'canvas-host', updateBar: true } }));
  } catch (_err) {}
  if (window.parent === window) {
    publish({ type: 'canvas-ready' });
  }
  true;
})();
`

function CanvasNativeWebView({ url, agentUrl, themeMessage, onCanvasError, onCanvasCapabilities, onBuildSucceeded }: BridgeProps) {
  const WebView = require('react-native-webview').default
  const webViewRef = useRef<any>(null)
  const readyRef = useRef(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ phase: string; message: string } | null>(null)
  // A rebuild produced new output; the bar lives above the WebView so it never
  // covers the page (mirrors the web iframe path).
  const [updateAvailable, setUpdateAvailable] = useState(false)

  const nativeCookie = useMemo(
    () => (Platform.OS !== 'web' ? (nativeSessionCookie() ?? undefined) : undefined),
    [url],
  )
  const webViewSource = useMemo(() => {
    if (!nativeCookie || !url.includes('/agent-proxy')) return { uri: url }
    return { uri: url, headers: { Cookie: nativeCookie } }
  }, [url, nativeCookie])

  const sendToWebView = useCallback((msg: unknown) => {
    webViewRef.current?.postMessage(JSON.stringify(msg))
  }, [])

  useEffect(() => {
    readyRef.current = false
    setLoading(true)
    setError(null)
  }, [url])

  // Send theme when it changes
  useEffect(() => {
    if (themeMessage && readyRef.current) sendToWebView(themeMessage)
  }, [themeMessage, sendToWebView])

  const dismissLoading = useCallback(() => {
    if (readyRef.current) {
      setLoading(false)
      return
    }
    readyRef.current = true
    setLoading(false)
    if (themeMessage) sendToWebView(themeMessage)
  }, [themeMessage, sendToWebView])

  const handleRetry = useCallback(() => {
    readyRef.current = false
    setError(null)
    setLoading(true)
    webViewRef.current?.reload?.()
  }, [])

  const onMessage = useCallback((e: any) => {
    try {
      const msg = JSON.parse(e.nativeEvent.data)

      if (msg.type === 'canvas-ready') {
        dismissLoading()
        setUpdateAvailable(false)
      } else if (msg.type === 'canvas-update-available') {
        setUpdateAvailable(true)
        onBuildSucceeded?.()
      } else if (msg.type === 'canvas-capabilities') {
        onCanvasCapabilities?.({ supportsTheme: !!msg.supportsTheme })
      } else if (msg.type === 'canvas-error') {
        const route = typeof msg.route === 'string' ? (msg.route as string) : undefined
        const recentActions = Array.isArray(msg.recentActions)
          ? (msg.recentActions as CanvasErrorAction[])
          : undefined
        const message = msg.error as string
        postCanvasError(agentUrl, {
          phase: msg.phase as string,
          error: message,
          route,
          recentActions,
        })
        setLoading(false)
        setError({ phase: msg.phase as string, message })
        onCanvasError?.(
          msg.phase as 'compile' | 'runtime',
          message,
          { route, recentActions },
        )
      }
    } catch {}
  }, [agentUrl, dismissLoading, onCanvasError, onCanvasCapabilities, onBuildSucceeded])

  const onNativeLoadEnd = useCallback(() => {
    // Canvas-bridge only posts `canvas-ready` when `window.parent !== window`
    // (iframe). A native WebView is a top-level document, so that handshake
    // never fires and the overlay would sit on top of an already-painted
    // preview. Document load is the native readiness signal.
    dismissLoading()
  }, [dismissLoading])

  const onNativeError = useCallback((e: { nativeEvent?: { description?: string; domain?: string } }) => {
    const message = e.nativeEvent?.description || e.nativeEvent?.domain || 'Unable to load preview'
    setLoading(false)
    setError({ phase: 'runtime', message })
  }, [])

  const handleUpdateRefresh = useCallback(() => {
    setUpdateAvailable(false)
    webViewRef.current?.reload?.()
  }, [])

  return (
    <View style={styles.container}>
      {updateAvailable && (
        <CanvasUpdateBar
          testID="canvas-update-bar"
          onRefresh={handleUpdateRefresh}
          onDismiss={() => setUpdateAvailable(false)}
        />
      )}
      <WebView
        ref={webViewRef}
        source={webViewSource}
        style={styles.webview}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        onMessage={onMessage}
        onLoadEnd={onNativeLoadEnd}
        onError={onNativeError}
        originWhitelist={['*']}
        allowsInlineMediaPlayback={true}
        mediaPlaybackRequiresUserAction={false}
        injectedJavaScript={NATIVE_CANVAS_MESSAGE_BRIDGE}
      />
      {loading && !error && (
        <View style={styles.loadingOverlay}>
          <Spinner tone="muted" size="large" />
          <Text style={styles.loadingText}>Loading preview…</Text>
        </View>
      )}
      {error && (
        <View style={styles.errorOverlay}>
          <Text style={styles.errorIcon}>⚠️</Text>
          <Text style={styles.errorTitle}>
            {error.phase === 'compile' ? 'Build Error' : 'Runtime Error'}
          </Text>
          <Text style={styles.errorMessage} numberOfLines={4}>
            {error.message}
          </Text>
          <TouchableOpacity style={styles.retryButton} onPress={handleRetry}>
            <Text style={styles.retryButtonText}>Retry</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  previewPane: {
    flex: 1,
  },
  webview: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  // Colours come from the live accent (`useAccentColors`) in CanvasUpdateBar so
  // the bar matches apps/mobile/components/UpdateBanner.tsx in every accent and
  // in both light and dark; only layout lives here.
  updateBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    paddingHorizontal: 32,
    position: 'relative',
  },
  updateBarText: {
    fontSize: 12,
    fontWeight: '500',
  },
  updateBarButton: {
    marginLeft: 8,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 4,
  },
  updateBarButtonText: {
    fontSize: 12,
    fontWeight: '600',
  },
  updateBarDismiss: {
    position: 'absolute',
    right: 8,
    top: 0,
    bottom: 0,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  updateBarDismissText: {
    fontSize: 15,
    lineHeight: 15,
  },
  placeholder: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  loadingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.05)',
    zIndex: 10,
  },
  loadingText: {
    marginTop: 12,
    fontSize: 13,
    color: '#888',
  },
  errorOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.03)',
    zIndex: 10,
    padding: 24,
  },
  errorIcon: {
    fontSize: 32,
    marginBottom: 12,
  },
  errorTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: '#e74c3c',
    marginBottom: 8,
  },
  errorMessage: {
    fontSize: 12,
    color: '#666',
    textAlign: 'center',
    maxWidth: 400,
    marginBottom: 16,
    fontFamily: 'monospace',
  },
  retryButton: {
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderRadius: 6,
    backgroundColor: '#333',
  },
  retryButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#fff',
  },
})
