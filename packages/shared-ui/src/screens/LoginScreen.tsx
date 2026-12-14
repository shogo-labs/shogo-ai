// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Universal LoginScreen (React Native + NativeWind)
 *
 * Cross-platform auth screen with sign-in/sign-up tabs.
 * Uses shared-ui primitives backed by React Native.
 */

import React, { useState, useEffect, useMemo, useRef } from 'react'
import type { ImageSourcePropType } from 'react-native'
import { View, Text, TextInput, ScrollView, KeyboardAvoidingView, Platform, Pressable, useWindowDimensions, Image, useColorScheme, Alert as RNAlert, Linking, Animated, Easing } from 'react-native'
import Svg, { G, Path, Rect } from 'react-native-svg'
import { Eye, EyeOff, X } from 'lucide-react-native'
import { Button } from '../primitives/Button'
import { Card, CardContent } from '../primitives/Card'
import { Input } from '../primitives/Input'
import { Alert, AlertDescription } from '../primitives/Alert'
import { Separator } from '../primitives/Separator'
import { cn } from '../primitives/cn'
import { ShogoWordmark } from '../branding/ShogoWordmark'
import { Spinner } from '../primitives/Spinner'

/** ~`text-muted-foreground` — lucide icons need explicit color */
const PASSWORD_TOGGLE_ICON_COLOR = '#71717a'

function PasswordVisibilityToggle({
  showPassword,
  onToggle,
  disabled,
}: {
  showPassword: boolean
  onToggle: () => void
  disabled?: boolean
}) {
  return (
    <Pressable
      onPress={onToggle}
      className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5"
      disabled={disabled}
      role="button"
      accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
    >
      {showPassword ? (
        <EyeOff size={20} color={PASSWORD_TOGGLE_ICON_COLOR} strokeWidth={2} />
      ) : (
        <Eye size={20} color={PASSWORD_TOGGLE_ICON_COLOR} strokeWidth={2} />
      )}
    </Pressable>
  )
}

/**
 * Google “G” multicolor mark (paths from Google’s hosted sample SVG).
 * Rendered with react-native-svg — `Image` + `require('*.svg')` is unreliable on web.
 * @see https://developers.google.com/identity/branding-guidelines
 */
/** Light / dark label & button tokens per Google Sign in with Google branding (light + dark themes). */
const GOOGLE_CTA_LABEL_LIGHT = '#3C4043'
const GOOGLE_CTA_LABEL_DARK = '#E3E3E3'
const GOOGLE_CTA_FILL_LIGHT = '#FFFFFF'
const GOOGLE_CTA_STROKE_LIGHT = '#747775'
const GOOGLE_CTA_FILL_DARK = '#131314'
const GOOGLE_CTA_STROKE_DARK = '#8E918F'

function GoogleGMark({ size = 20, whiteBacking = false }: { size?: number; whiteBacking?: boolean }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20">
      {whiteBacking ? <Rect width={20} height={20} fill="transparent" /> : null}
      <G transform="translate(-12 -10)">
        <Path d="M31.6 20.2273C31.6 19.5182 31.5364 18.8364 31.4182 18.1818H22V22.05H27.3818C27.15 23.3 26.4455 24.3591 25.3864 25.0682V27.5773H28.6182C30.5091 25.8364 31.6 23.2727 31.6 20.2273Z" fill="#4285F4" />
        <Path d="M22 30C24.7 30 26.9636 29.1045 28.6181 27.5773L25.3863 25.0682C24.4909 25.6682 23.3454 26.0227 22 26.0227C19.3954 26.0227 17.1909 24.2636 16.4045 21.9H13.0636V24.4909C14.7091 27.7591 18.0909 30 22 30Z" fill="#34A853" />
        <Path d="M16.4045 21.9C16.2045 21.3 16.0909 20.6591 16.0909 20C16.0909 19.3409 16.2045 18.7 16.4045 18.1V15.5091H13.0636C12.3864 16.8591 12 18.3864 12 20C12 21.6136 12.3864 23.1409 13.0636 24.4909L16.4045 21.9Z" fill="#FBBC04" />
        <Path d="M22 13.9773C23.4681 13.9773 24.7863 14.4818 25.8227 15.4727L28.6909 12.6045C26.9591 10.9909 24.6954 10 22 10C18.0909 10 14.7091 12.2409 13.0636 15.5091L16.4045 18.1C17.1909 15.7364 19.3954 13.9773 22 13.9773Z" fill="#E94235" />
      </G>
    </Svg>
  )
}

function useGoogleCtaTheme(colorScheme?: 'light' | 'dark') {
  const systemScheme = useColorScheme()
  const resolved = colorScheme ?? (systemScheme === 'dark' ? 'dark' : 'light')
  const isDark = resolved === 'dark'
  return {
    isDark,
    labelColor: isDark ? GOOGLE_CTA_LABEL_DARK : GOOGLE_CTA_LABEL_LIGHT,
    fill: isDark ? GOOGLE_CTA_FILL_DARK : GOOGLE_CTA_FILL_LIGHT,
    stroke: isDark ? GOOGLE_CTA_STROKE_DARK : GOOGLE_CTA_STROKE_LIGHT,
  }
}

function GoogleContinueButton({
  onPress,
  colorScheme,
  disabled,
  nativeLanding = false,
}: {
  onPress: () => void
  colorScheme?: 'light' | 'dark'
  /** Disabled while a social sign-in is in flight: a second tap dismisses the
   *  OAuth sheet the first one opened (SHO-430). */
  disabled?: boolean
  nativeLanding?: boolean
}) {
  const theme = useGoogleCtaTheme(colorScheme)
  const { isDark, labelColor } = theme
  const fill = nativeLanding ? '#2C2C2E' : theme.fill
  const stroke = nativeLanding ? '#2C2C2E' : theme.stroke
  return (
    <Pressable
      role="button"
      accessibilityLabel="Continue with Google"
      aria-disabled={disabled}
      disabled={disabled}
      onPress={onPress}
      style={{
        width: '100%',
        minHeight: 50,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 13,
        paddingHorizontal: 24,
        borderRadius: 16,
        borderWidth: 1,
        backgroundColor: fill,
        borderColor: stroke,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }}>
        <View style={{ marginRight: 10 }} accessible={false}>
          <GoogleGMark whiteBacking={isDark} />
        </View>
        <Text
          style={{
            fontSize: 15,
            lineHeight: 20,
            fontWeight: '600',
            letterSpacing: -0.1,
            color: labelColor,
          }}
        >
          Continue with Google
        </Text>
      </View>
    </Pressable>
  )
}

// ─── Sign in with Apple button ────────────────────────────────────────────────
// Per Apple HIG (https://developer.apple.com/design/human-interface-guidelines/sign-in-with-apple):
// - Black fill in light mode, white fill in dark mode (we mirror per `colorScheme`).
// - Corner radius matches surrounding controls.
// - Logo + "Continue with Apple" label, vertically centered.
// - Logo height = ~43% of button height; label uses SF Pro / system font.
function AppleLogoMark({ size = 18, color = '#FFFFFF' }: { size?: number; color?: string }) {
  // Apple-glyph SVG path (public-domain rendition of the Apple Inc. logo).
  // Sourced from Apple's Sign in with Apple resources package, simplified.
  return (
    <Svg width={size} height={size * (24 / 20)} viewBox="0 0 24 24" fill="none">
      <Path
        d="M16.365 1.43c0 1.14-.41 2.18-1.23 3.13-.99 1.13-2.18 1.79-3.47 1.69-.02-.13-.04-.27-.04-.43 0-1.09.47-2.26 1.3-3.18C13.74.7 14.83.04 16.32 0c.02.04.04.13.04.43.01.34.01.67.01 1zM21.6 17.55c-.5 1.16-.74 1.68-1.39 2.71-.91 1.43-2.19 3.21-3.78 3.22-1.42.02-1.78-.92-3.7-.91-1.92.01-2.32.93-3.74.92-1.59-.02-2.81-1.62-3.71-3.05C2.84 16.89 2.6 11.96 4.18 9.36c1.13-1.85 2.91-2.93 4.59-2.93 1.7 0 2.78.93 4.19.93 1.37 0 2.21-.93 4.19-.93 1.49 0 3.07.81 4.19 2.21-3.69 2.02-3.09 7.29.26 8.91z"
        fill={color}
      />
    </Svg>
  )
}

function AppleContinueButton({
  onPress,
  colorScheme,
  disabled,
}: {
  onPress: () => void
  colorScheme?: 'light' | 'dark'
  disabled?: boolean
}) {
  const systemScheme = useColorScheme()
  const resolved = colorScheme ?? (systemScheme === 'dark' ? 'dark' : 'light')
  const isDark = resolved === 'dark'
  const fill = isDark ? '#FFFFFF' : '#000000'
  const fg = isDark ? '#000000' : '#FFFFFF'
  return (
    <Pressable
      role="button"
      accessibilityLabel="Continue with Apple"
      aria-disabled={disabled}
      onPress={onPress}
      disabled={disabled}
      style={{
        width: '100%',
        minHeight: 50,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 13,
        paddingHorizontal: 24,
        borderRadius: 16,
        backgroundColor: fill,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <View style={{ marginRight: 10, marginTop: -2 }} accessible={false}>
        <AppleLogoMark size={19} color={fg} />
      </View>
      <Text
        style={{
          fontSize: 15,
          lineHeight: 20,
          fontWeight: '600',
          letterSpacing: -0.1,
          color: fg,
        }}
      >
        Continue with Apple
      </Text>
    </Pressable>
  )
}

const LOGIN_HERO_BREAKPOINT = 768
/** Responsive web viewports at or below this width use the native phone surface. */
const LOGIN_PHONE_WEB_MAX_WIDTH = LOGIN_HERO_BREAKPOINT - 1
const LOGIN_SHOWCASE_MIN_WIDTH = 1024

/** Native-landing typewriter lines. The hero text scales down to stay on one line. */
const NATIVE_LANDING_HERO_PHRASES = [
  'Automate my inbox',
  'Summarize my meetings',
  'Build a presentation',
  'Analyze this spreadsheet',
  'Create a project plan',
  'Draft a customer reply',
] as const

/** Light veil only — the compact web form sits over the login artwork. */
const MOBILE_HERO_SCRIM_LIGHT = 'rgba(255, 255, 255, 0.1)'
const MOBILE_HERO_SCRIM_DARK = 'rgba(9, 9, 11, 0.28)'

type Tab = 'signin' | 'signup'
export type { Tab as AuthTab }

/**
 * Passive privacy/terms notice shown on every sign-in and sign-up surface
 * (web + iOS + Android). Continuing with any auth action (email, Google, or
 * Apple) implies acceptance — users no longer have to tick a checkbox.
 */
const PRIVACY_URL = 'https://shogo.ai/privacy'
const TERMS_URL = 'https://shogo.ai/terms'

/**
 * The consent notice's Privacy / Terms links.
 *
 * A host that can present an in-app browser passes `onOpenExternalLink`; the
 * mobile app hands in `expo-web-browser`'s `openBrowserAsync`, which is what
 * keeps the policy on screen instead of handing it to another app. Without
 * that prop — the web and desktop panels — a browser tab is the right target.
 *
 * Failures are logged, never alerted: the alert this replaces was raised on a
 * device where the link did not open at all, so App Review saw a policy link
 * that could not be read (SHO-430).
 */
function defaultOpenExternalLink(url: string): void {
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer')
    return
  }
  Linking.openURL(url).catch((error) => {
    console.warn('[LoginScreen] link did not open', url, error)
  })
}

function resolveOpenExternalLink(
  onOpenExternalLink?: (url: string) => void,
): (url: string) => void {
  return onOpenExternalLink ?? defaultOpenExternalLink
}

const CONSENT_ONE_LINE_STYLE = { fontSize: 11, lineHeight: 14, textAlign: 'center' } as const
const CONSENT_WRAPPED_STYLE = {
  fontSize: 11,
  lineHeight: 14,
  textAlign: 'center',
  flexWrap: 'wrap',
} as const
const CONSENT_LINK_STYLE = { fontWeight: '600' } as const
const CONSENT_LINK_UNDERLINED_STYLE = {
  fontWeight: '600',
  textDecorationLine: 'underline',
} as const

function ConsentNotice({
  singleLine = false,
  onOpenExternalLink,
}: { singleLine?: boolean; onOpenExternalLink?: (url: string) => void } = {}) {
  const openLink = resolveOpenExternalLink(onOpenExternalLink)
  const linkStyle = singleLine ? CONSENT_LINK_STYLE : CONSENT_LINK_UNDERLINED_STYLE
  return (
    <Text
      className="text-muted-foreground mt-1"
      numberOfLines={singleLine ? 1 : undefined}
      adjustsFontSizeToFit={singleLine}
      minimumFontScale={singleLine ? 0.7 : undefined}
      style={singleLine ? CONSENT_ONE_LINE_STYLE : CONSENT_WRAPPED_STYLE}
    >
      By continuing, you agree to our{' '}
      <Text
        className="text-brand-landing"
        style={linkStyle}
        onPress={() => openLink(PRIVACY_URL)}
        accessibilityRole="link"
        accessibilityLabel="Privacy Policy"
      >
        Privacy Policy
      </Text>
      {' '}and{' '}
      <Text
        className="text-brand-landing"
        style={linkStyle}
        onPress={() => openLink(TERMS_URL)}
        accessibilityRole="link"
        accessibilityLabel="Terms of Use"
      >
        Terms of Use
      </Text>
      .
    </Text>
  )
}

export interface InAppBrowserPrompt {
  /** Which app's webview this is. */
  app: 'instagram' | 'facebook'
  /** Android `intent://` link that reopens this page in Chrome. */
  androidIntentUrl: string
  /** This page's URL, for iOS's Copy link. */
  copyUrl: string
}

export interface LoginScreenProps {
  onSignIn: (email: string, password: string) => Promise<void>
  /**
   * Email + password sign-up. No name: the account is created with an empty
   * name and onboarding asks for it, where the person is already answering
   * questions (SHO-613).
   */
  onSignUp: (email: string, password: string) => Promise<void>
  /**
   * Passwordless email sign-in (SHO-613). Both must be provided for the
   * "Email me a code" path to appear; without them the screen is exactly the
   * email+password / Google / Apple screen it was.
   */
  onSendEmailCode?: (email: string) => Promise<void>
  onVerifyEmailCode?: (email: string, code: string) => Promise<void>
  /**
   * Set when the page is running inside Instagram/Facebook's webview. Google's
   * OAuth is refused there (`disallowed_useragent`), so the Google button is
   * replaced by an "open in your browser" prompt and the email-code path is
   * promoted to the primary call to action.
   */
  inAppBrowser?: InAppBrowserPrompt | null
  /** The tab to open on. Defaults to Sign In. */
  initialTab?: Tab
  /** Called when the person switches tabs (the host writes it back to the URL). */
  onTabChange?: (tab: Tab) => void
  onGoogleSignIn?: () => void
  /**
   * Optional Apple "Continue with Apple" handler. When provided, the screen
   * renders a Sign in with Apple button alongside (or instead of) the Google
   * one. Mobile (`apps/mobile`) gates this on `Platform.OS === 'ios'` to
   * comply with App Store Guideline 4.8 — Apple requires Sign in with Apple
   * as an equivalent option whenever the app offers third-party login on iOS.
   * Android, web, and desktop intentionally don't pass this prop and continue
   * showing only Google.
   */
  onAppleSignIn?: () => void
  /** Called when the user taps "Forgot password?" with the current email field value (may be empty). */
  onForgotPassword?: (email: string) => void | Promise<void>
  isLoading?: boolean
  error?: string | null
  onClearError?: () => void
  colorScheme?: 'light' | 'dark'
  /**
   * Pass `require('…/assets/login/….jpg')` from the **host app** (e.g. Expo) so Metro web resolves the file.
   * A `require` inside `shared-ui` often points outside the app package and can yield broken URLs on web.
   */
  loginHeroImage?: ImageSourcePropType
  /** When `colorScheme` is dark, this image is used instead of `loginHeroImage` (optional — defaults to `loginHeroImage`). */
  loginHeroImageDark?: ImageSourcePropType
  /** Right-hand panel for wide desktop web windows; without it the form is centered. */
  desktopShowcase?: React.ReactNode
  /**
   * Opens a link from the consent notice (Privacy Policy / Terms of Use).
   *
   * The mobile app hands in `expo-web-browser`'s `openBrowserAsync` so the
   * policy opens *inside* the app. `Linking.openURL` on iOS hands the URL to
   * another app and failed outright on the device in App Review, where the only
   * outcome was the "Couldn't open link" alert — a Guideline 5.1.1 rejection
   * risk (SHO-430). Without this prop the panel opens a browser tab.
   */
  onOpenExternalLink?: (url: string) => void
}

function isValidEmail(email: string): boolean {
  if (!email || email.trim().length === 0) return false
  const parts = email.split('@')
  if (parts.length !== 2) return false
  const [localPart, domainPart] = parts
  if (!localPart || localPart.length === 0 || localPart.length > 64) return false
  if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return false
  if (!domainPart || domainPart.length === 0 || domainPart.length > 253) return false
  if (domainPart.startsWith('.') || domainPart.startsWith('-') || domainPart.endsWith('.') || domainPart.endsWith('-')) return false
  if (!domainPart.includes('.')) return false
  const domainParts = domainPart.split('.')
  if (domainParts.length < 2) return false
  const tld = domainParts[domainParts.length - 1]
  if (!tld || tld.length < 2 || !/^[a-zA-Z]+$/.test(tld)) return false
  for (const segment of domainParts) {
    if (segment.length === 0 || segment.length > 63) return false
    if (!/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(segment)) return false
  }
  return true
}

function getPasswordStrength(password: string): { score: number; label: string; color: string } {
  if (!password) return { score: 0, label: '', color: '' }
  let score = 0
  if (password.length >= 8) score++
  if (password.length >= 12) score++
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score++
  if (/\d/.test(password)) score++
  if (/[^a-zA-Z0-9]/.test(password)) score++
  score = Math.min(score, 4)
  const levels = [
    { label: 'Very weak', color: 'bg-red-500' },
    { label: 'Weak', color: 'bg-orange-500' },
    { label: 'Fair', color: 'bg-yellow-500' },
    { label: 'Good', color: 'bg-lime-500' },
    { label: 'Strong', color: 'bg-green-500' },
  ]
  return { score, ...levels[score] }
}

function authFieldStyles(darkSurface: boolean) {
  return {
    labelClassName: darkSurface
      ? 'text-sm font-medium text-zinc-200'
      : 'text-sm font-medium text-foreground',
    inputClassName: darkSurface
      ? 'border-zinc-700 bg-zinc-900 text-zinc-100'
      : undefined,
    placeholderTextColor: darkSurface ? '#A1A1AA' : undefined,
  }
}

function SignInForm({
  onSignIn,
  onForgotPassword,
  isLoading,
  error,
  onClearError,
  onScrollToBottom,
  darkSurface = false,
}: Pick<LoginScreenProps, 'onSignIn' | 'onForgotPassword' | 'isLoading' | 'error' | 'onClearError'> & {
  onScrollToBottom?: () => void
  darkSurface?: boolean
}) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [forgotSending, setForgotSending] = useState(false)
  const passwordRef = useRef<TextInput>(null)
  const {
    labelClassName,
    inputClassName,
    placeholderTextColor,
  } = authFieldStyles(darkSurface)

  const focusPassword = () => {
    passwordRef.current?.focus()
    setTimeout(() => onScrollToBottom?.(), 100)
  }

  const handleSubmit = async () => {
    if (!email || !password) return
    await onSignIn(email, password)
  }

  const handleForgotPassword = async () => {
    if (!onForgotPassword || forgotSending || isLoading) return
    const trimmed = email.trim()
    if (!trimmed) {
      RNAlert.alert('Email required', 'Enter your email address, then tap Forgot password again.')
      return
    }
    setForgotSending(true)
    try {
      await onForgotPassword(trimmed)
    } finally {
      setForgotSending(false)
    }
  }

  return (
    <View className="gap-4">
      <View className="gap-1.5">
        <Text className={labelClassName}>Email</Text>
        <Input
          testID="auth-email-input"
          placeholder="you@example.com"
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          value={email}
          onChangeText={(t) => { setEmail(t); onClearError?.() }}
          disabled={isLoading}
          returnKeyType="next"
          blurOnSubmit={false}
          onSubmitEditing={focusPassword}
          className={inputClassName}
          placeholderTextColor={placeholderTextColor}
        />
      </View>

      <View className="gap-1.5">
        <View className="flex-row justify-between items-center">
          <Text className={labelClassName}>Password</Text>
          <Pressable
            onPress={handleForgotPassword}
            disabled={!onForgotPassword || forgotSending || isLoading}
            role="link"
            accessibilityLabel="Forgot password"
            aria-disabled={!onForgotPassword || forgotSending || isLoading}
          >
            <Text
              className={cn(
                'text-sm text-brand-landing',
                (!onForgotPassword || forgotSending || isLoading) && 'opacity-50',
              )}
            >
              {forgotSending ? 'Sending…' : 'Forgot password?'}
            </Text>
          </Pressable>
        </View>
        <View className="relative">
          <Input
            testID="auth-password-input"
            ref={passwordRef}
            placeholder="Enter your password"
            secureTextEntry={!showPassword}
            value={password}
            onChangeText={(t) => { setPassword(t); onClearError?.() }}
            disabled={isLoading}
            onSubmitEditing={handleSubmit}
            returnKeyType="go"
            onFocus={onScrollToBottom}
            className={inputClassName}
            placeholderTextColor={placeholderTextColor}
          />
          <PasswordVisibilityToggle
            showPassword={showPassword}
            onToggle={() => setShowPassword(!showPassword)}
            disabled={isLoading}
          />
        </View>
      </View>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Button variant="brand" onPress={handleSubmit} disabled={isLoading || !email || !password} className="mt-1">
        {isLoading ? <Spinner tone="onBrand" size="small" /> : 'Sign In'}
      </Button>
    </View>
  )
}

function SignUpForm({
  onSignUp,
  isLoading,
  error,
  onClearError,
  onScrollToBottom,
  darkSurface = false,
}: Pick<LoginScreenProps, 'onSignUp' | 'isLoading' | 'error' | 'onClearError'> & {
  onScrollToBottom?: () => void
  darkSurface?: boolean
}) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [emailTouched, setEmailTouched] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const emailRef = useRef<TextInput>(null)
  const passwordRef = useRef<TextInput>(null)
  const {
    labelClassName,
    inputClassName,
    placeholderTextColor,
  } = authFieldStyles(darkSurface)

  const isEmailValid = useMemo(() => isValidEmail(email), [email])
  const showEmailError = emailTouched && email.length > 0 && !isEmailValid
  const passwordStrength = useMemo(() => getPasswordStrength(password), [password])
  // No name field (SHO-613): asking for it here was the second thing between an
  // ad click and an account, and it is not needed to create one. Onboarding
  // asks for it once the session exists.
  const isFormValid = isEmailValid && password.length >= 8

  const focusPassword = () => {
    passwordRef.current?.focus()
    setTimeout(() => onScrollToBottom?.(), 100)
  }

  const handleSubmit = async () => {
    if (!isFormValid) return
    await onSignUp(email, password)
  }

  return (
    <View className="gap-4">
      <View className="gap-1.5">
        <Text className={labelClassName}>Email</Text>
        <View className="relative">
          <Input
            ref={emailRef}
            placeholder="you@example.com"
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            value={email}
            onChangeText={(t) => { setEmail(t); onClearError?.() }}
            onBlur={() => setEmailTouched(true)}
            disabled={isLoading}
            returnKeyType="next"
            blurOnSubmit={false}
            onSubmitEditing={focusPassword}
            className={inputClassName}
            placeholderTextColor={placeholderTextColor}
          />
          {emailTouched && email.length > 0 ? (
            <View className="absolute right-3 top-1/2 -translate-y-1/2">
              <Text className={cn('text-xs', isEmailValid ? 'text-green-500' : 'text-red-500')}>
                {isEmailValid ? '✓' : '✗'}
              </Text>
            </View>
          ) : null}
        </View>
        {showEmailError ? (
          <Text className="text-xs text-red-500">Please enter a valid email address</Text>
        ) : null}
      </View>

      <View className="gap-1.5">
        <Text className={labelClassName}>Password</Text>
        <View className="relative">
          <Input
            testID="auth-signup-password-input"
            ref={passwordRef}
            placeholder="Create a password (min 8 chars)"
            secureTextEntry={!showPassword}
            value={password}
            onChangeText={(t) => { setPassword(t); onClearError?.() }}
            disabled={isLoading}
            onSubmitEditing={handleSubmit}
            returnKeyType="go"
            onFocus={onScrollToBottom}
            className={inputClassName}
            placeholderTextColor={placeholderTextColor}
          />
          <PasswordVisibilityToggle
            showPassword={showPassword}
            onToggle={() => setShowPassword(!showPassword)}
            disabled={isLoading}
          />
        </View>
        {password.length > 0 ? (
          <View className="gap-1">
            <View className="flex-row gap-1">
              {[0, 1, 2, 3].map((i) => (
                <View
                  key={i}
                  className={cn(
                    'flex-1 h-1.5 rounded-full',
                    i < passwordStrength.score ? passwordStrength.color : 'bg-muted',
                  )}
                />
              ))}
            </View>
            <Text className={cn(
              'text-xs',
              passwordStrength.score <= 1 && 'text-red-500',
              passwordStrength.score === 2 && 'text-yellow-600',
              passwordStrength.score >= 3 && 'text-green-600',
            )}>
              {passwordStrength.label}
              {password.length < 8 ? ' • Minimum 8 characters' : ''}
            </Text>
          </View>
        ) : null}
      </View>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Button variant="brand" onPress={handleSubmit} disabled={isLoading || !isFormValid} className="mt-1">
        {isLoading ? <Spinner tone="onBrand" size="small" /> : 'Sign Up'}
      </Button>
    </View>
  )
}

/** How long the resend link stays disabled, in seconds. */
const EMAIL_CODE_RESEND_SECONDS = 30
const EMAIL_CODE_LENGTH = 6

/**
 * Passwordless email sign-in (SHO-613).
 *
 * Two steps, both on this page: an address, then the 6-digit code mailed to it.
 * This is the path that works inside Instagram/Facebook's in-app browser —
 * Google's OAuth is refused there, and a magic *link* would open in a different
 * browser from the one the visitor is in, so the session would land somewhere
 * they are not. A code keeps the session, and the ad's intent params, on the
 * page the ad opened.
 *
 * The server creates the account on a correct code when the address is new, so
 * the same form serves Sign Up and Sign In; the tab only changes the wording.
 */
function EmailCodeForm({
  onSendCode,
  onVerifyCode,
  isLoading,
  error,
  onClearError,
  onScrollToBottom,
  darkSurface = false,
  activeTab,
}: {
  onSendCode: (email: string) => Promise<void>
  onVerifyCode: (email: string, code: string) => Promise<void>
  isLoading?: boolean
  error?: string | null
  onClearError?: () => void
  onScrollToBottom?: () => void
  darkSurface?: boolean
  activeTab: Tab
}) {
  const [step, setStep] = useState<'email' | 'code'>('email')
  const [email, setEmail] = useState('')
  const [sentTo, setSentTo] = useState('')
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const codeRef = useRef<TextInput>(null)
  const {
    labelClassName,
    inputClassName,
    placeholderTextColor,
  } = authFieldStyles(darkSurface)

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  const isEmailValid = useMemo(() => isValidEmail(email), [email])
  const codeComplete = code.length === EMAIL_CODE_LENGTH

  const send = async (address: string) => {
    if (sending || isLoading) return
    setSending(true)
    try {
      await onSendCode(address)
      setSentTo(address)
      setStep('code')
      setCode('')
      setCooldown(EMAIL_CODE_RESEND_SECONDS)
      setTimeout(() => codeRef.current?.focus(), 150)
      setTimeout(() => onScrollToBottom?.(), 150)
    } catch {
      // The host puts the reason on `error`; staying on the address step lets
      // the person fix a typo and retry.
    } finally {
      setSending(false)
    }
  }

  const verify = async () => {
    if (!codeComplete || isLoading) return
    try {
      await onVerifyCode(sentTo, code)
    } catch {
      setCode('')
      codeRef.current?.focus()
    }
  }

  const useDifferentEmail = () => {
    onClearError?.()
    setStep('email')
    setCode('')
    setCooldown(0)
  }

  if (step === 'email') {
    return (
      <View className="gap-4">
        <View className="gap-1.5">
          <Text className={labelClassName}>Email</Text>
          <Input
            placeholder="you@example.com"
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            value={email}
            onChangeText={(value) => { setEmail(value); onClearError?.() }}
            disabled={isLoading || sending}
            returnKeyType="send"
            onSubmitEditing={() => isEmailValid && void send(email.trim())}
            className={inputClassName}
            placeholderTextColor={placeholderTextColor}
          />
          <Text className="text-xs text-muted-foreground">
            We&apos;ll email you a 6-digit code. No password to remember.
          </Text>
        </View>

        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        <Button
          variant="brand"
          onPress={() => void send(email.trim())}
          disabled={isLoading || sending || !isEmailValid}
          className="mt-1"
        >
          {sending ? <Spinner tone="onBrand" size="small" /> : 'Email me a code'}
        </Button>
      </View>
    )
  }

  return (
    <View className="gap-4">
      <View className="gap-1.5">
        <Text className={labelClassName}>Code</Text>
        <Input
          ref={codeRef}
          placeholder="123456"
          keyboardType="number-pad"
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={EMAIL_CODE_LENGTH}
          value={code}
          onChangeText={(value) => { setCode(value.replace(/\D/g, '')); onClearError?.() }}
          disabled={isLoading}
          returnKeyType="go"
          onSubmitEditing={() => void verify()}
          className={inputClassName}
          placeholderTextColor={placeholderTextColor}
        />
        <Text className="text-xs text-muted-foreground">
          {`Sent to ${sentTo}. It expires in 10 minutes.`}
        </Text>
      </View>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Button
        variant="brand"
        onPress={() => void verify()}
        disabled={isLoading || !codeComplete}
        className="mt-1"
      >
        {isLoading ? <Spinner tone="onBrand" size="small" /> : activeTab === 'signup' ? 'Create account' : 'Sign In'}
      </Button>

      <View className="flex-row items-center justify-center gap-3">
        <Pressable
          onPress={() => void send(sentTo)}
          disabled={cooldown > 0 || sending || isLoading}
          role="button"
          accessibilityLabel={cooldown > 0 ? `Resend available in ${cooldown} seconds` : 'Resend code'}
          aria-disabled={cooldown > 0 || sending || isLoading}
        >
          <Text
            className={cn(
              'text-sm text-brand-landing',
              (cooldown > 0 || sending || isLoading) && 'opacity-50',
            )}
          >
            {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend code'}
          </Text>
        </Pressable>
        <Text className="text-muted-foreground">·</Text>
        <Pressable onPress={useDifferentEmail} role="button" accessibilityLabel="Use a different email">
          <Text className="text-sm text-brand-landing">Use a different email</Text>
        </Pressable>
      </View>
    </View>
  )
}

/**
 * What replaces the Google button inside Instagram/Facebook's webview.
 *
 * Google refuses its OAuth flow in an embedded webview (`disallowed_useragent`),
 * so offering the button there is a dead end that looks like the site is broken.
 * The two ways out that actually work, per platform:
 *
 *   - Android has `intent://`, which hands the current page to Chrome. If
 *     Chrome is not installed, `S.browser_fallback_url` opens whatever browser
 *     is there instead of an "app not found" error.
 *   - iOS has no equivalent — the person is told to use ••• → "Open in external
 *     browser", with a Copy link button for the case where they would rather
 *     paste it. The email paths sit right above, so leaving is a choice and not
 *     the only way to continue.
 */
function InAppBrowserNotice({
  prompt,
  isLoading,
  dark = false,
}: {
  prompt: InAppBrowserPrompt
  isLoading?: boolean
  /** The always-dark native landing card (its surface is inline-styled, not themed). */
  dark?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const isAndroid =
    typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent ?? '')
  const titleStyle = dark ? { color: '#FFFFFF' } : undefined
  const bodyStyle = dark ? { color: '#98989D' } : undefined
  const buttonStyle = dark ? { backgroundColor: '#3A3A3C' } : undefined
  const buttonTextStyle = dark ? { color: '#FFFFFF' } : undefined

  const openInBrowser = () => {
    if (typeof window === 'undefined') return
    window.location.href = prompt.androidIntentUrl
  }

  const copyLink = () => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (!clipboard?.writeText) return
    clipboard
      .writeText(prompt.copyUrl)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      })
      .catch(() => {})
  }

  return (
    <View
      className={cn('gap-2 rounded-xl border p-4', dark ? 'border-zinc-700' : 'border-border bg-card')}
      accessibilityLabel="Google sign-in needs your browser"
    >
      <Text
        className={cn('text-sm font-semibold', !dark && 'text-foreground')}
        style={titleStyle}
      >
        Open in your browser to continue with Google
      </Text>
      {isAndroid ? (
        <>
          <Pressable
            onPress={openInBrowser}
            disabled={isLoading}
            role="button"
            accessibilityLabel="Open in browser"
            style={buttonStyle}
            className={cn('items-center rounded-lg py-3', !dark && 'bg-secondary', isLoading && 'opacity-50')}
          >
            <Text
              className={cn('text-sm font-medium', !dark && 'text-foreground')}
              style={buttonTextStyle}
            >
              Open in browser
            </Text>
          </Pressable>
          <Text className={cn('text-xs', !dark && 'text-muted-foreground')} style={bodyStyle}>
            {`Google blocks sign-in inside the ${prompt.app === 'instagram' ? 'Instagram' : 'Facebook'} app. `}
            Or use email below — no need to switch apps.
          </Text>
        </>
      ) : (
        <>
          <Text className={cn('text-xs', !dark && 'text-muted-foreground')} style={bodyStyle}>
            Tap ••• at the top of the page, then “Open in external browser”.
          </Text>
          <Pressable
            onPress={copyLink}
            disabled={isLoading}
            role="button"
            accessibilityLabel="Copy link"
            style={buttonStyle}
            className={cn('items-center rounded-lg py-3', !dark && 'bg-secondary', isLoading && 'opacity-50')}
          >
            <Text
              className={cn('text-sm font-medium', !dark && 'text-foreground')}
              style={buttonTextStyle}
            >
              {copied ? 'Link copied' : 'Copy link'}
            </Text>
          </Pressable>
        </>
      )}
    </View>
  )
}

/**
 * The form area every layout renders: password form or email-code form, plus
 * the link that switches between them when the host wired the code path.
 *
 * `codePrimary` promotes the code to the default (Sign Up inside an in-app
 * browser, where the password form is still available but Google is not). The
 * layouts key this on the active tab so switching tabs starts fresh.
 */
function AuthFormBody({
  activeTab,
  onSignIn,
  onSignUp,
  onForgotPassword,
  onSendEmailCode,
  onVerifyEmailCode,
  isLoading,
  error,
  onClearError,
  onScrollToBottom,
  darkSurface = false,
  codePrimary = false,
}: Pick<
  LoginScreenProps,
  | 'onSignIn'
  | 'onSignUp'
  | 'onForgotPassword'
  | 'onSendEmailCode'
  | 'onVerifyEmailCode'
  | 'isLoading'
  | 'error'
  | 'onClearError'
> & {
  activeTab: Tab
  onScrollToBottom?: () => void
  darkSurface?: boolean
  codePrimary?: boolean
}) {
  const canUseCode = !!onSendEmailCode && !!onVerifyEmailCode
  const [useCode, setUseCode] = useState(codePrimary && canUseCode)

  const showCode = canUseCode && useCode

  return (
    <View className="gap-4">
      {showCode ? (
        <EmailCodeForm
          onSendCode={onSendEmailCode}
          onVerifyCode={onVerifyEmailCode}
          isLoading={isLoading}
          error={error}
          onClearError={onClearError}
          onScrollToBottom={onScrollToBottom}
          darkSurface={darkSurface}
          activeTab={activeTab}
        />
      ) : activeTab === 'signin' ? (
        <SignInForm
          onSignIn={onSignIn}
          onForgotPassword={onForgotPassword}
          isLoading={isLoading}
          error={error}
          onClearError={onClearError}
          onScrollToBottom={onScrollToBottom}
          darkSurface={darkSurface}
        />
      ) : (
        <SignUpForm
          onSignUp={onSignUp}
          isLoading={isLoading}
          error={error}
          onClearError={onClearError}
          onScrollToBottom={onScrollToBottom}
          darkSurface={darkSurface}
        />
      )}

      {canUseCode ? (
        <Pressable
          onPress={() => {
            onClearError?.()
            setUseCode((current) => !current)
          }}
          disabled={isLoading}
          role="link"
          accessibilityLabel={showCode ? 'Use a password instead' : 'Email me a code instead'}
          aria-disabled={isLoading}
          className="items-center py-1"
        >
          <Text className={cn('text-sm text-brand-landing', isLoading && 'opacity-50')}>
            {showCode ? 'Use a password instead' : 'Email me a code instead'}
          </Text>
        </Pressable>
      ) : null}
    </View>
  )
}

function NativeLoginBackdrop({ source }: { source: ImageSourcePropType }) {
  return (
    <>
      <Image
        source={source}
        accessible={false}
        accessibilityIgnoresInvertColors
        blurRadius={Platform.OS === 'ios' ? 24 : 16}
        resizeMode="cover"
        style={{
          position: 'absolute',
          top: -24,
          right: -24,
          bottom: -24,
          left: -24,
          width: 'auto',
          height: 'auto',
          transform: [{ scale: 1.04 }],
        }}
      />
      <View
        pointerEvents="none"
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.58)',
        }}
      />
    </>
  )
}

function NativeMobileLoginPanel({
  onSignIn,
  onSignUp,
  onGoogleSignIn,
  onAppleSignIn,
  onForgotPassword,
  onSendEmailCode,
  onVerifyEmailCode,
  inAppBrowser,
  initialTab,
  onTabChange,
  isLoading,
  error,
  onClearError,
  onOpenExternalLink,
  colorScheme,
  heroSource,
}: LoginScreenProps & { heroSource: ImageSourcePropType }) {
  const openLink = resolveOpenExternalLink(onOpenExternalLink)
  // The tab the URL asked for (SHO-613). A link that opens this screen inside
  // an in-app browser starts here too — that is the ad traffic this exists for.
  const [activeTab, setActiveTab] = useState<Tab>(initialTab ?? 'signin')
  const [showEmailForm, setShowEmailForm] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [typedHeroText, setTypedHeroText] = useState('')
  const [heroIdle, setHeroIdle] = useState(false)
  const cursorOpacity = useRef(new Animated.Value(1)).current
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const scrollRef = useRef<ScrollView>(null)
  const isNarrow = windowWidth < 375
  const isCompactHeight = windowHeight < 720
  const heroFontSize = isNarrow ? 34 : windowWidth >= 600 ? 48 : 42
  const heroLineHeight = heroFontSize + 6
  const cursorSize = isNarrow ? 30 : windowWidth >= 600 ? 40 : 36
  const heroTextStyle = {
    color: '#FFFFFF' as const,
    fontSize: heroFontSize,
    lineHeight: heroLineHeight,
    fontWeight: '700' as const,
    letterSpacing: -1.4,
    textShadowColor: 'rgba(0, 0, 0, 0.72)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 12,
  }

  useEffect(() => { if (error) setDismissed(false) }, [error])
  useEffect(() => {
    if (!heroIdle) {
      cursorOpacity.setValue(1)
      return
    }
    const blink = Animated.loop(
      Animated.sequence([
        Animated.delay(180),
        Animated.timing(cursorOpacity, {
          toValue: 0.18,
          duration: 320,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(cursorOpacity, {
          toValue: 1,
          duration: 320,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
      ]),
    )
    blink.start()
    return () => {
      blink.stop()
      cursorOpacity.setValue(1)
    }
  }, [heroIdle, cursorOpacity])
  useEffect(() => {
    let phraseIndex = 0
    let characterIndex = 0
    let deleting = false
    let animationTimer: ReturnType<typeof setTimeout>

    const tick = () => {
      const target = NATIVE_LANDING_HERO_PHRASES[phraseIndex]

      if (!deleting) {
        if (characterIndex >= target.length) {
          setHeroIdle(true)
          deleting = true
          animationTimer = setTimeout(tick, 1550)
          return
        }
        characterIndex += 1
        setTypedHeroText(target.slice(0, characterIndex))
        const typed = target[characterIndex - 1]
        animationTimer = setTimeout(tick, typed === ' ' ? 82 : 44 + ((characterIndex * 11) % 20))
        return
      }

      setHeroIdle(false)
      if (characterIndex <= 0) {
        deleting = false
        phraseIndex = (phraseIndex + 1) % NATIVE_LANDING_HERO_PHRASES.length
        animationTimer = setTimeout(tick, 200)
        return
      }
      characterIndex -= 1
      setTypedHeroText(target.slice(0, characterIndex))
      animationTimer = setTimeout(tick, 18)
    }

    animationTimer = setTimeout(tick, 240)
    return () => clearTimeout(animationTimer)
  }, [])

  const displayError = dismissed ? null : error
  const dismissError = () => setDismissed(true)
  const switchTab = (tab: Tab) => { setActiveTab(tab); onTabChange?.(tab); setDismissed(true) }
  const scrollToBottom = () => {
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 150)
  }
  const formHeroFontSize = isCompactHeight ? 26 : isNarrow ? 30 : 34
  const formHeroLineHeight = formHeroFontSize + 6
  const formCursorSize = isCompactHeight ? 24 : isNarrow ? 26 : 30

  if (!showEmailForm) {
    return (
      <View style={{ flex: 1, width: '100%', backgroundColor: '#000000', overflow: 'hidden' }}>
        <NativeLoginBackdrop source={heroSource} />
        <View
          accessible
          accessibilityRole="header"
          accessibilityLabel="Shogo"
          style={{
            zIndex: 1,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            paddingTop: isCompactHeight ? 36 : 56,
            paddingBottom: 12,
          }}
        >
          <ShogoWordmark colorScheme="dark" className="h-9 w-36" decorative />
        </View>
        <View
          style={{
            flex: 1,
            zIndex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: isNarrow ? 18 : 28,
            paddingBottom: isCompactHeight ? 32 : 80,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'center' }}>
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.5}
              maxFontSizeMultiplier={1.15}
              style={heroTextStyle}
            >
              {typedHeroText}
            </Text>
            <Animated.Image
              source={shogoRadialCursor}
              accessible={false}
              style={{
                width: cursorSize,
                height: cursorSize,
                borderRadius: cursorSize / 2,
                marginLeft: isNarrow ? 6 : 8,
                marginTop: 6,
                opacity: cursorOpacity,
              }}
              resizeMode="contain"
            />
          </View>
        </View>

        <View
          style={{
            zIndex: 1,
            width: '100%',
            maxWidth: 600,
            alignSelf: 'center',
            backgroundColor: 'rgba(28, 28, 30, 0.97)',
            borderTopLeftRadius: isNarrow ? 28 : 34,
            borderTopRightRadius: isNarrow ? 28 : 34,
            paddingHorizontal: isNarrow ? 16 : 20,
            paddingTop: isCompactHeight ? 18 : 24,
            paddingBottom: isCompactHeight ? 12 : 18,
          }}
        >
          {onAppleSignIn ? (
            <View style={{ marginBottom: 12 }}>
              <AppleContinueButton onPress={onAppleSignIn} colorScheme="dark" disabled={isLoading} />
            </View>
          ) : null}
          {inAppBrowser ? (
            <View style={{ marginBottom: 12 }}>
              <InAppBrowserNotice prompt={inAppBrowser} isLoading={isLoading} dark />
            </View>
          ) : onGoogleSignIn ? (
            <View style={{ marginBottom: 12 }}>
              <GoogleContinueButton onPress={onGoogleSignIn} colorScheme="dark" nativeLanding disabled={isLoading} />
            </View>
          ) : null}
          <Pressable
            onPress={() => setShowEmailForm(true)}
            disabled={isLoading}
            role="button"
            accessibilityLabel="Log in or sign up with email"
            style={{
              minHeight: 50,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 16,
              backgroundColor: '#2C2C2E',
              opacity: isLoading ? 0.5 : 1,
            }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 15, lineHeight: 20, fontWeight: '600', letterSpacing: -0.1 }}>
              Log in or sign up
            </Text>
          </Pressable>
          <Text
            maxFontSizeMultiplier={1.1}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.7}
            style={{ color: '#98989D', fontSize: 11, lineHeight: 14, textAlign: 'center', marginTop: isCompactHeight ? 10 : 14 }}
          >
            By continuing, you agree to Shogo&apos;s{' '}
            <Text
              onPress={() => openLink(PRIVACY_URL)}
              accessibilityRole="link"
              style={{ color: '#C7C7CC' }}
            >
              Privacy Policy
            </Text>
            {' '}and{' '}
            <Text
              onPress={() => openLink(TERMS_URL)}
              accessibilityRole="link"
              style={{ color: '#C7C7CC' }}
            >
              Terms of Use
            </Text>
            .
          </Text>
        </View>
      </View>
    )
  }

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, width: '100%', backgroundColor: '#000000', overflow: 'hidden' }}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <NativeLoginBackdrop source={heroSource} />
      <View
        style={{
          zIndex: 2,
          paddingHorizontal: 20,
          paddingTop: isCompactHeight ? 8 : 16,
          paddingBottom: 8,
        }}
      >
        <View style={{ height: 44, alignItems: 'center', justifyContent: 'center' }}>
          <View
            accessible
            accessibilityRole="header"
            accessibilityLabel="Shogo"
            style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 48 }}
          >
            <ShogoWordmark
              colorScheme="dark"
              className={isNarrow ? 'h-7 w-28' : 'h-8 w-32'}
              decorative
            />
          </View>
          <Pressable
            onPress={() => { setShowEmailForm(false); dismissError() }}
            accessibilityRole="button"
            accessibilityLabel="Close email login"
            style={{
              position: 'absolute',
              right: 0,
              top: 1,
              width: 42,
              height: 42,
              borderRadius: 21,
              backgroundColor: '#2C2C2E',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <X size={24} color="#FFFFFF" strokeWidth={2.5} />
          </Pressable>
        </View>
      </View>

      <ScrollView
        ref={scrollRef}
        style={{ flex: 1, zIndex: 1 }}
        contentContainerStyle={{ flexGrow: 1 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        <View
          style={{
            flexGrow: 1,
            minHeight: isCompactHeight ? 72 : 108,
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: isNarrow ? 18 : 28,
            paddingVertical: 8,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'center' }}>
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={1.15}
              style={{ ...heroTextStyle, fontSize: formHeroFontSize, lineHeight: formHeroLineHeight }}
            >
              {typedHeroText}
            </Text>
            <Animated.Image
              source={shogoRadialCursor}
              accessible={false}
              style={{
                width: formCursorSize,
                height: formCursorSize,
                borderRadius: formCursorSize / 2,
                marginLeft: isNarrow ? 6 : 8,
                marginTop: 4,
                opacity: cursorOpacity,
              }}
              resizeMode="contain"
            />
          </View>
        </View>

        <View
          style={{
            width: '100%',
            maxWidth: 480,
            alignSelf: 'center',
            backgroundColor: 'rgba(28, 28, 30, 0.97)',
            borderTopLeftRadius: 34,
            borderTopRightRadius: 34,
            paddingHorizontal: 24,
            paddingTop: 28,
            paddingBottom: 24,
          }}
        >
          <Text
            style={{ color: '#FAFAFA', fontSize: 28, lineHeight: 34, fontWeight: '700', letterSpacing: -0.5 }}
          >
            {activeTab === 'signin' ? 'Welcome back' : 'Create your Shogo account'}
          </Text>
          <Text
            style={{ color: '#A1A1AA', fontSize: 16, lineHeight: 22, marginTop: 6, marginBottom: 22 }}
          >
            {activeTab === 'signin' ? 'Log in to keep building.' : 'Start turning your ideas into software.'}
          </Text>

          <View
            className="mb-5 flex-row rounded-xl bg-zinc-800 p-1"
            role="tablist"
          >
            {(['signin', 'signup'] as Tab[]).map((tab) => (
              <Pressable
                key={tab}
                onPress={() => switchTab(tab)}
                role="tab"
                aria-selected={activeTab === tab}
                accessibilityLabel={tab === 'signin' ? 'Log in' : 'Sign up'}
                className={cn(
                  'flex-1 items-center rounded-lg py-3',
                  activeTab === tab && 'bg-zinc-900',
                )}
              >
                <Text
                  className={cn(
                    'text-base font-medium',
                    activeTab === tab ? 'text-zinc-50' : 'text-zinc-400',
                  )}
                >
                  {tab === 'signin' ? 'Log in' : 'Sign up'}
                </Text>
              </Pressable>
            ))}
          </View>

          <AuthFormBody
            key={activeTab}
            activeTab={activeTab}
            onSignIn={onSignIn}
            onSignUp={onSignUp}
            onForgotPassword={onForgotPassword}
            onSendEmailCode={onSendEmailCode}
            onVerifyEmailCode={onVerifyEmailCode}
            isLoading={isLoading}
            error={displayError}
            onClearError={dismissError}
            onScrollToBottom={scrollToBottom}
            darkSurface
            codePrimary={!!inAppBrowser}
          />

          <View className="mt-5">
            <ConsentNotice singleLine onOpenExternalLink={openLink} />
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

/** Preserve the existing compact browser layout; the native redesign must not leak into web. */
function CompactWebLoginPanel({
  onSignIn,
  onSignUp,
  onGoogleSignIn,
  onAppleSignIn,
  onForgotPassword,
  onSendEmailCode,
  onVerifyEmailCode,
  inAppBrowser,
  initialTab,
  onTabChange,
  isLoading,
  error,
  onClearError,
  onOpenExternalLink,
  colorScheme,
  heroSource,
}: LoginScreenProps & { heroSource: ImageSourcePropType }) {
  const [activeTab, setActiveTab] = useState<Tab>(initialTab ?? 'signin')
  const [dismissed, setDismissed] = useState(false)
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const scrollRef = useRef<ScrollView>(null)
  const scheme = colorScheme ?? 'light'
  const scrimColor = scheme === 'dark' ? MOBILE_HERO_SCRIM_DARK : MOBILE_HERO_SCRIM_LIGHT

  useEffect(() => { if (error) setDismissed(false) }, [error])

  const displayError = dismissed ? null : error
  const dismissError = () => setDismissed(true)
  const switchTab = (tab: Tab) => { setActiveTab(tab); onTabChange?.(tab); setDismissed(true) }
  const scrollToBottom = () => {
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 150)
  }

  return (
    <View style={{ flex: 1, width: '100%', position: 'relative', overflow: 'hidden' }}>
      <Image
        source={heroSource}
        style={{ position: 'absolute', top: 0, left: 0, width: windowWidth, height: windowHeight, zIndex: 0 }}
        resizeMode="cover"
        accessibilityIgnoresInvertColors
      />
      <View
        pointerEvents="none"
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: scrimColor, zIndex: 1 }}
      />
      <KeyboardAvoidingView style={{ flex: 1, backgroundColor: 'transparent', zIndex: 2 }}>
        <ScrollView
          ref={scrollRef}
          style={{ flex: 1, backgroundColor: 'transparent' }}
          contentContainerStyle={{ flexGrow: 1, minHeight: windowHeight, justifyContent: 'center', padding: 16 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
        >
          <Card className="w-full max-w-md self-center border-border bg-card shadow-lg">
            <CardContent className="p-6">
              <View className="items-center mb-6">
                <ShogoWordmark colorScheme={scheme} className="h-11 w-44" />
                <Text className="text-sm text-muted-foreground mt-1">
                  Sign in to your account or create a new one
                </Text>
              </View>

              <View className="flex-row bg-secondary rounded-lg p-1 mb-5" role="tablist">
                {(['signin', 'signup'] as Tab[]).map((tab) => (
                  <Pressable
                    key={tab}
                    onPress={() => switchTab(tab)}
                    role="tab"
                    aria-selected={activeTab === tab}
                    accessibilityLabel={tab === 'signin' ? 'Sign In' : 'Sign Up'}
                    className={cn('flex-1 py-2 rounded-md items-center', activeTab === tab ? 'bg-card' : '')}
                    style={activeTab === tab ? {
                      shadowColor: '#000',
                      shadowOffset: { width: 0, height: 1 },
                      shadowOpacity: 0.05,
                      shadowRadius: 2,
                      elevation: 1,
                    } : undefined}
                  >
                    <Text className={cn('text-sm font-medium', activeTab === tab ? 'text-foreground' : 'text-muted-foreground')}>
                      {tab === 'signin' ? 'Sign In' : 'Sign Up'}
                    </Text>
                  </Pressable>
                ))}
              </View>

              <AuthFormBody
                key={activeTab}
                activeTab={activeTab}
                onSignIn={onSignIn}
                onSignUp={onSignUp}
                onForgotPassword={onForgotPassword}
                onSendEmailCode={onSendEmailCode}
                onVerifyEmailCode={onVerifyEmailCode}
                isLoading={isLoading}
                error={displayError}
                onClearError={dismissError}
                onScrollToBottom={scrollToBottom}
                codePrimary={!!inAppBrowser}
              />

              <View className="mt-4"><ConsentNotice onOpenExternalLink={onOpenExternalLink} /></View>

              {(inAppBrowser || onGoogleSignIn || onAppleSignIn) ? (
                <>
                  <View className="flex-row items-center my-5">
                    <View className="flex-1"><Separator /></View>
                    <Text className="px-3 text-xs text-muted-foreground uppercase">or</Text>
                    <View className="flex-1"><Separator /></View>
                  </View>
                  {onAppleSignIn ? (
                    <View style={{ marginBottom: onGoogleSignIn ? 12 : 0 }}>
                      <AppleContinueButton onPress={onAppleSignIn} colorScheme={colorScheme} disabled={isLoading} />
                    </View>
                  ) : null}
                  {inAppBrowser ? (
                    <InAppBrowserNotice prompt={inAppBrowser} isLoading={isLoading} />
                  ) : onGoogleSignIn ? (
                    <GoogleContinueButton onPress={onGoogleSignIn} colorScheme={colorScheme} disabled={isLoading} />
                  ) : null}
                </>
              ) : null}
            </CardContent>
          </Card>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  )
}

const logoLight = require('../../../../apps/mobile/assets/shogo-logo-words.svg')
const logoDark = require('../../../../apps/mobile/assets/shogo-logo-words-white.svg')
const shogoRadialCursor = require('../../../../apps/mobile/assets/ic_playstore_legacy.png')
const loginHeroLight = require('../../../../apps/mobile/assets/login/shogo-login3.jpg')
const loginHeroDark = require('../../../../apps/mobile/assets/login/shogo-login3.jpg')

function DesktopFormPanel({ onSignIn, onSignUp, onGoogleSignIn, onAppleSignIn, onForgotPassword, onSendEmailCode, onVerifyEmailCode, inAppBrowser, initialTab, onTabChange, isLoading, error, onClearError, onOpenExternalLink, colorScheme }: LoginScreenProps) {
  const [activeTab, setActiveTab] = useState<Tab>(initialTab ?? 'signin')
  const [dismissed, setDismissed] = useState(false)
  const scrollRef = useRef<ScrollView>(null)

  useEffect(() => { if (error) setDismissed(false) }, [error])

  const displayError = dismissed ? null : error
  const dismissError = () => setDismissed(true)
  const switchTab = (tab: Tab) => { setActiveTab(tab); onTabChange?.(tab); setDismissed(true) }
  const scrollToBottom = () => {
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 150)
  }

  return (
    <View className="flex-1 bg-background">
      <View style={{ paddingTop: 32, paddingHorizontal: 48 }}>
        <Image
          source={colorScheme === 'dark' ? logoDark : logoLight}
          style={{ width: 140, height: 48 }}
          resizeMode="contain"
        />
      </View>

      <ScrollView
        ref={scrollRef}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: 'center',
          alignItems: 'center',
          paddingHorizontal: 48,
          paddingVertical: 32,
        }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ maxWidth: 400, width: '100%' }}>
          <Text className="text-2xl font-bold text-foreground" style={{ marginBottom: 16 }}>
            {activeTab === 'signin' ? 'Log in to your account' : 'Create a Shogo account'}
          </Text>

          <View className="flex-row bg-secondary rounded-lg p-1 mb-5" role="tablist">
            {(['signin', 'signup'] as Tab[]).map((tab) => (
              <Pressable
                key={tab}
                onPress={() => switchTab(tab)}
                role="tab"
                aria-selected={activeTab === tab}
                accessibilityLabel={tab === 'signin' ? 'Sign In' : 'Sign Up'}
                className={cn(
                  'flex-1 py-2 rounded-md items-center',
                  activeTab === tab ? 'bg-card' : '',
                )}
                style={activeTab === tab ? {
                  shadowColor: '#000',
                  shadowOffset: { width: 0, height: 1 },
                  shadowOpacity: 0.05,
                  shadowRadius: 2,
                  elevation: 1,
                } : undefined}
              >
                <Text className={cn(
                  'text-sm font-medium',
                  activeTab === tab ? 'text-foreground' : 'text-muted-foreground',
                )}>
                  {tab === 'signin' ? 'Sign In' : 'Sign Up'}
                </Text>
              </Pressable>
            ))}
          </View>

          <AuthFormBody
            key={activeTab}
            activeTab={activeTab}
            onSignIn={onSignIn}
            onSignUp={onSignUp}
            onForgotPassword={onForgotPassword}
            onSendEmailCode={onSendEmailCode}
            onVerifyEmailCode={onVerifyEmailCode}
            isLoading={isLoading}
            error={displayError}
            onClearError={dismissError}
            onScrollToBottom={scrollToBottom}
          />

          <View className="mt-4">
            <ConsentNotice onOpenExternalLink={onOpenExternalLink} />
          </View>

          {(inAppBrowser || onGoogleSignIn || onAppleSignIn) ? (
            <>
              <View className="flex-row items-center my-5">
                <View className="flex-1"><Separator /></View>
                <Text className="px-3 text-xs text-muted-foreground uppercase">or</Text>
                <View className="flex-1"><Separator /></View>
              </View>
              {onAppleSignIn ? (
                <View style={{ marginBottom: onGoogleSignIn ? 12 : 0 }}>
                  <AppleContinueButton onPress={onAppleSignIn} colorScheme={colorScheme} disabled={isLoading} />
                </View>
              ) : null}
              {onGoogleSignIn ? (
                <GoogleContinueButton onPress={onGoogleSignIn} colorScheme={colorScheme} disabled={isLoading} />
              ) : inAppBrowser ? (
                <InAppBrowserNotice prompt={inAppBrowser} isLoading={isLoading} />
              ) : null}
            </>
          ) : null}
        </View>
      </ScrollView>
    </View>
  )
}

function resolveLoginHeroArtwork(
  scheme: 'light' | 'dark',
  props: LoginScreenProps,
): ImageSourcePropType {
  if (scheme === 'dark' && props.loginHeroImageDark != null)
    return props.loginHeroImageDark
  if (props.loginHeroImage != null)
    return props.loginHeroImage
  return scheme === 'dark' ? loginHeroDark : loginHeroLight
}

export function LoginScreen(props: LoginScreenProps) {
  const { width } = useWindowDimensions()
  const isWeb = Platform.OS === 'web'
  const isDesktopWeb = isWeb && width >= LOGIN_HERO_BREAKPOINT
  const isPhoneWeb = isWeb && width <= LOGIN_PHONE_WEB_MAX_WIDTH
  const scheme = props.colorScheme ?? 'light'
  const heroArtwork = resolveLoginHeroArtwork(scheme, props)

  if (!isWeb || isPhoneWeb) {
    return <NativeMobileLoginPanel {...props} heroSource={heroArtwork} />
  }

  if (!isDesktopWeb) {
    return <CompactWebLoginPanel {...props} heroSource={heroArtwork} />
  }

  if (props.desktopShowcase && width >= LOGIN_SHOWCASE_MIN_WIDTH) {
    return (
      <View className="flex-1 flex-row bg-background">
        <View style={{ width: '46%', maxWidth: 680 }}>
          <DesktopFormPanel {...props} />
        </View>
        <View style={{ flex: 1, padding: 12, paddingLeft: 0 }}>
          {props.desktopShowcase}
        </View>
      </View>
    )
  }

  return (
    <View className="flex-1 bg-background">
      <DesktopFormPanel {...props} />
    </View>
  )
}
