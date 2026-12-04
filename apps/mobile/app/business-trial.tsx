// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { useEffect, useRef, useState } from 'react'
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { randomUUID } from 'expo-crypto'
import { useAuth } from '../contexts/auth'
import { api, createHttpClient, type BusinessTrialStatus } from '../lib/api'
import { setActiveWorkspaceId } from '../lib/workspace-store'
import { PLAN_PRICING } from '../lib/billing-config'
import { formatApiError } from '@shogo/shared-app/chat'
import {
  BUSINESS_TRIAL_DAYS,
  businessTrialWorkspaceDescription,
  businessTrialWorkspaceName,
  businessTrialWorkspaceTitle,
  isBusinessTrialActivePlan,
  isBusinessTrialEmail,
  type BusinessTrialStep,
} from '../lib/business-trial-flow'

const businessPrice = `$${PLAN_PRICING.business.monthly}`

function stepNumber(step: BusinessTrialStep): number {
  if (step === 'email') return 1
  if (step === 'payment') return 2
  return 3
}

function queryValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function isAuthenticationError(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false
  const error = reason as {
    status?: unknown
    code?: unknown
    details?: { error?: { code?: unknown } }
  }
  return error.status === 401
    || error.code === 'UNAUTHORIZED'
    || error.code === 'AUTH_SESSION_EXPIRED'
    || error.details?.error?.code === 'unauthorized'
}

function isTrialUnavailableError(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false
  const error = reason as { code?: unknown; details?: { error?: { code?: unknown } } }
  return error.code === 'trial_not_eligible' || error.details?.error?.code === 'trial_not_eligible'
}

function isExistingAccountError(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false
  const error = reason as { code?: unknown; details?: { error?: { code?: unknown } } }
  return error.code === 'USER_ALREADY_EXISTS' || error.details?.error?.code === 'USER_ALREADY_EXISTS'
}

export default function BusinessTrialScreen() {
  const router = useRouter()
  const { width } = useWindowDimensions()
  const { signUp, signOut, user, isLoading: authLoading } = useAuth()
  const { checkout: checkoutParam, workspace: workspaceParam, session_id: sessionParam, demo: demoParam } = useLocalSearchParams<{
    checkout?: string | string[]
    workspace?: string | string[]
    session_id?: string | string[]
    demo?: string | string[]
  }>()
  const [step, setStep] = useState<BusinessTrialStep>('email')
  const [email, setEmail] = useState('')
  const [accountEmail, setAccountEmail] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [trialEndsAt, setTrialEndsAt] = useState<string | null>(null)
  const [trialConfirmed, setTrialConfirmed] = useState(false)
  const [activationRetry, setActivationRetry] = useState(0)
  const [emailSubmitted, setEmailSubmitted] = useState(false)
  const [trialStatus, setTrialStatus] = useState<BusinessTrialStatus | null>(null)
  const [trialStatusLoading, setTrialStatusLoading] = useState(false)
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null)
  const [trialStatusRetry, setTrialStatusRetry] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [signInRequired, setSignInRequired] = useState(false)
  const [trialUnavailable, setTrialUnavailable] = useState(false)
  const submitting = useRef(false)
  const isLocalDemo = Platform.OS === 'web' && typeof window !== 'undefined'
    && ['localhost', '127.0.0.1'].includes(window.location.hostname) && queryValue(demoParam) === '1'
  const checkout = queryValue(checkoutParam)
  const workspaceId = queryValue(workspaceParam)
  const sessionId = queryValue(sessionParam)
  const activeEmail = isLocalDemo ? accountEmail : user?.email
  const renewalLabel = trialEndsAt && !Number.isNaN(new Date(trialEndsAt).getTime())
    ? new Date(trialEndsAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })
    : null

  useEffect(() => {
    if (user?.email) setEmail(user.email)
  }, [user?.email])

  useEffect(() => {
    if (isLocalDemo || authLoading || checkout === 'success' || !emailSubmitted) return
    if (!user) {
      setTrialStatus(null)
      setSelectedWorkspaceId(null)
      setTrialStatusLoading(false)
      return
    }

    let cancelled = false
    setTrialStatusLoading(true)
    void api.getBusinessTrialStatus(createHttpClient()).then((status) => {
      if (cancelled) return
      setTrialStatus(status)
      if (status.action === 'select_workspace') {
        setSelectedWorkspaceId((current) => {
          if (current && status.workspaces.some((workspace) => workspace.id === current)) return current
          if (workspaceId && status.workspaces.some((workspace) => workspace.id === workspaceId)) return workspaceId
          return status.workspaces.length === 1 ? status.workspaces[0].id : null
        })
      } else {
        setSelectedWorkspaceId(null)
      }
      setStep((current) => current === 'email' ? 'payment' : current)
    }).catch((reason) => {
      if (!cancelled) {
        setError(`Could not check your trial options. ${formatApiError(reason)}`)
        setSignInRequired(isAuthenticationError(reason))
      }
    }).finally(() => {
      if (!cancelled) setTrialStatusLoading(false)
    })
    return () => { cancelled = true }
  }, [isLocalDemo, authLoading, emailSubmitted, user?.id, checkout, workspaceId, trialStatusRetry])

  useEffect(() => {
    if (checkout === 'canceled') {
      setError('Checkout was canceled. Your account is ready whenever you want to start the trial.')
      // Email confirmation happened before the visitor opened Stripe.
      setEmailSubmitted(true)
      if (user) setTrialStatusLoading(true)
      setStep('payment')
      return
    }
    if (checkout !== 'success') return

    setStep('activating')
    if (!workspaceId || !sessionId) {
      setError('The checkout return link is incomplete. Open Billing to check your plan, or contact support.')
      return
    }
    if (authLoading) return
    if (!user) {
      setError('Sign in with the email you used for Checkout to finish activating your trial.')
      return
    }

    let cancelled = false
    let attempts = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    setError(null)
    setTrialConfirmed(false)
    setTrialUnavailable(false)

    const waitForTrial = async () => {
      try {
        const plans = await api.getWorkspacePlans(createHttpClient(), [workspaceId])
        if (isBusinessTrialActivePlan(plans[workspaceId])) {
          if (!cancelled) {
            setTrialConfirmed(true)
            const plan = await api.getWorkspacePlan(createHttpClient(), workspaceId).catch(() => null)
            try {
              const onboarding = await api.completeOnboarding(createHttpClient(), { intent: 'team' })
              if (!onboarding.ok) throw new Error('Studio setup did not complete.')
            } catch (reason) {
              if (!cancelled) setError(`Your Business trial is active, but Studio setup could not finish. ${formatApiError(reason)}`)
              return
            }
            if (cancelled) return
            setActiveWorkspaceId(workspaceId)
            setTrialEndsAt(plan?.trialEndsAt ?? null)
            setStep('active')
            setError(null)
          }
          return
        }
      } catch (reason) {
        if (!cancelled && attempts >= 11) {
          setError(`Your checkout is confirmed, but setup is still pending. ${formatApiError(reason)}`)
          return
        }
      }

      attempts += 1
      if (attempts >= 12) {
        if (!cancelled) setError('Your checkout is confirmed, but the Business trial is not visible yet. Try again in a moment.')
        return
      }
      timer = setTimeout(() => { void waitForTrial() }, 1_000)
    }

    void api.verifyCheckout(createHttpClient(), sessionId).then((verified) => {
      if (cancelled) return
      if (!verified.ok || verified.workspaceId !== workspaceId || verified.planId !== 'business' || !verified.trialing) {
        setError('Checkout did not activate a Business free trial. Please check Billing or contact support.')
        return
      }
      void waitForTrial()
    }).catch((reason) => {
      if (!cancelled) {
        setTrialUnavailable(isTrialUnavailableError(reason))
        setError(formatApiError(reason))
      }
    })
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [checkout, workspaceId, sessionId, authLoading, user?.id, activationRetry])

  const openSignIn = () => {
    const next = typeof window !== 'undefined' ? `${window.location.pathname}${window.location.search}` : '/business-trial'
    router.push({ pathname: '/(auth)/sign-in', params: { mode: 'signin', next } } as any)
  }

  const useDifferentEmail = async () => {
    if (submitting.current) return
    setIsSubmitting(true)
    submitting.current = true
    setError(null)
    try {
      await signOut()
      setEmail('')
      setAccountEmail(null)
      setEmailSubmitted(false)
      setTrialStatus(null)
      setTrialStatusLoading(false)
      setSelectedWorkspaceId(null)
      setStep('email')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not switch accounts. Please try again.')
    } finally {
      submitting.current = false
      setIsSubmitting(false)
    }
  }

  const continueToPayment = async () => {
    if (submitting.current) return
    const submittedEmail = !isLocalDemo && user?.email ? user.email : email
    if (!isBusinessTrialEmail(submittedEmail)) {
      setError('Enter a valid email address to continue.')
      return
    }
    const normalizedEmail = submittedEmail.trim().toLowerCase()
    if (user && user.email.toLowerCase() !== normalizedEmail) {
      setError(`You are already signed in as ${user.email}. Use that email for this trial.`)
      return
    }
    setIsSubmitting(true)
    submitting.current = true
    setError(null)
    setSignInRequired(false)
    try {
      if (!user && !isLocalDemo) {
        // The existing auth API requires a password; keep it secret and let the user continue with email-based sign-in later.
        const result = await signUp('', normalizedEmail, randomUUID(), {
          callbackURL: '/business-trial',
        })
        if (result.requiresVerification) {
          setError('Your account was created, but automatic sign-in is unavailable. Sign in to continue the trial.')
          return
        }
      }
      setAccountEmail(normalizedEmail)
      setEmailSubmitted(true)
      if (user && !isLocalDemo) setTrialStatusLoading(true)
      setStep('payment')
    } catch (reason) {
      const accountExists = isExistingAccountError(reason)
      setError(accountExists
        ? 'An account already uses this email. Sign in to continue your Business trial.'
        : reason instanceof Error ? reason.message : 'Could not create your account. Please try again.')
      setSignInRequired(accountExists || isAuthenticationError(reason))
    } finally {
      submitting.current = false
      setIsSubmitting(false)
    }
  }

  const startTrial = async () => {
    if (submitting.current) return
    if (Platform.OS !== 'web' || typeof window === 'undefined') {
      setError('Open this trial from the Shogo website to continue with secure payment.')
      return
    }
    if (!isLocalDemo && !user) {
      setError('Sign in with your account email to continue to secure payment.')
      return
    }
    if (!isLocalDemo && !trialStatus) {
      setError('We are still checking your trial options. Please wait a moment.')
      return
    }
    if (!isLocalDemo && (trialStatus?.action === 'manage_existing_plan' || trialStatus?.action === 'ineligible')) {
      setError('This account cannot start another Business trial.')
      return
    }
    if (!isLocalDemo && trialStatus?.action === 'select_workspace' && !selectedWorkspaceId) {
      setError('Choose the Free workspace that should receive this Business trial.')
      return
    }
    const buyerEmail = isLocalDemo ? accountEmail ?? email.trim().toLowerCase() : user!.email
    if (!isLocalDemo && accountEmail && accountEmail.toLowerCase() !== buyerEmail.toLowerCase()) {
      setError(`You are signed in as ${buyerEmail}. Use this account to start the trial.`)
      return
    }
    setIsSubmitting(true)
    submitting.current = true
    setError(null)
    setSignInRequired(false)
    if (isLocalDemo) {
      setStep('active')
      setIsSubmitting(false)
      submitting.current = false
      return
    }
    try {
      const redirect = `${window.location.origin}/business-trial`
      const details = {
        planId: 'business',
        seats: 1,
        billingInterval: 'monthly' as const,
        userEmail: buyerEmail,
        trial: true,
        requireTrial: true,
        successUrl: `${redirect}?checkout=success&workspace=${selectedWorkspaceId ?? '{WORKSPACE_ID}'}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${redirect}?checkout=canceled&workspace=${selectedWorkspaceId ?? '{WORKSPACE_ID}'}`,
      }
      const data = selectedWorkspaceId
        ? await api.createCheckoutSession(createHttpClient(), { ...details, workspaceId: selectedWorkspaceId })
        : await api.createWorkspaceCheckout(createHttpClient(), { ...details, workspaceName: businessTrialWorkspaceName(buyerEmail) })
      if (!data.url) throw new Error('No secure checkout URL was returned. Please try again.')
      window.location.assign(data.url)
    } catch (reason) {
      setError(formatApiError(reason))
      setSignInRequired(isAuthenticationError(reason))
      setIsSubmitting(false)
      submitting.current = false
    }
  }

  const openStudio = (targetWorkspaceId?: string) => {
    const activeWorkspaceId = targetWorkspaceId ?? workspaceId ?? selectedWorkspaceId
    if (activeWorkspaceId) setActiveWorkspaceId(activeWorkspaceId)
    router.replace('/(app)' as any)
  }

  const openBilling = (targetWorkspaceId?: string) => {
    const activeWorkspaceId = targetWorkspaceId ?? workspaceId ?? selectedWorkspaceId
    if (activeWorkspaceId) setActiveWorkspaceId(activeWorkspaceId)
    router.replace({ pathname: '/(app)/billing', params: activeWorkspaceId ? { workspace: activeWorkspaceId } : {} } as any)
  }

  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
      <View style={styles.shell}>
        <View style={styles.brandRow}>
          <Text style={styles.brand}>shogo</Text>
          <Text style={styles.brandNote}>Business trial</Text>
        </View>

        {isLocalDemo && (
          <View style={styles.previewNotice}>
            <Text style={styles.previewText}>Local demo: no account, card, Stripe session, or Billing trial is created.</Text>
          </View>
        )}

        <View style={[styles.content, width < 800 && styles.contentNarrow]}>
          <View style={[styles.offerColumn, width < 800 && styles.narrowColumn]}>
            <Text style={styles.eyebrow}>START YOUR BUSINESS TRIAL</Text>
            <Text style={styles.title}>Build with your whole team.</Text>
            <Text style={styles.description}>Start with seven days of Business. You pay nothing today, and can cancel before your renewal date.</Text>

            <View style={styles.features}>
              {['Business workspace for your team', 'Advanced agent runs and integrations', 'Cancel anytime before your first payment'].map((feature) => (
                <View key={feature} style={styles.featureRow}>
                  <Text style={styles.check}>✓</Text>
                  <Text style={styles.featureText}>{feature}</Text>
                </View>
              ))}
            </View>

            <View style={styles.priceCard}>
              <Text style={styles.priceLabel}>Business plan</Text>
              <Text style={styles.price}>{businessPrice}<Text style={styles.priceUnit}> / seat / month</Text></Text>
              <Text style={styles.priceFinePrint}>$0 today. Your first charge is seven days after activation unless you cancel.</Text>
            </View>
          </View>

          <View style={[styles.checkoutColumn, width < 800 && styles.narrowColumn]}>
            <View style={styles.steps}>
              {['Your email', 'Payment', 'Start building'].map((label, index) => {
                const number = index + 1
                const current = stepNumber(step)
                return (
                  <View key={label} style={styles.stepItem}>
                    <View style={[styles.stepDot, number <= current && styles.stepDotActive]}>
                      <Text style={[styles.stepDotText, number <= current && styles.stepDotTextActive]}>{number}</Text>
                    </View>
                    <Text style={[styles.stepLabel, number === current && styles.stepLabelActive]}>{label}</Text>
                  </View>
                )
              })}
            </View>

            {step === 'email' && authLoading && !isLocalDemo && (
              <View style={styles.statusCard}>
                <Text style={styles.statusMark}>◌</Text>
                <Text style={styles.formTitle}>Loading your account…</Text>
                <Text style={styles.formCopy}>Please wait while we load your Shogo session.</Text>
              </View>
            )}

            {step === 'email' && user && !isLocalDemo && !authLoading && (
              <View>
                <Text style={styles.formTitle}>Continue with your Shogo account</Text>
                <Text style={styles.formCopy}>Continue with the email below, or use another email for this trial.</Text>
                <Text style={styles.accountText}>Current email: {user.email}</Text>
                {error && <Text style={styles.error}>{error}</Text>}
                <Pressable accessibilityRole="button" disabled={isSubmitting} onPress={() => { void continueToPayment() }} style={[styles.primaryButton, isSubmitting && styles.primaryButtonDisabled]}>
                  <Text style={styles.primaryButtonText}>{isSubmitting ? 'Continuing…' : 'Continue with this email'}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" disabled={isSubmitting} onPress={() => { void useDifferentEmail() }} style={styles.backButton}>
                  <Text style={styles.backButtonText}>{isSubmitting ? 'Switching accounts…' : 'Use another email'}</Text>
                </Pressable>
              </View>
            )}

            {step === 'email' && (!user || isLocalDemo) && !authLoading && (
              <View>
                <Text style={styles.formTitle}>{isLocalDemo ? 'Preview account setup' : 'Create your Shogo account'}</Text>
                <Text style={styles.formCopy}>{isLocalDemo ? 'Use a sample email. Nothing is saved.' : 'Use your email to create your account and begin your Business trial. You can sign in with an email code whenever you return.'}</Text>
                <Text style={styles.label}>Your email</Text>
                <TextInput
                  accessibilityLabel="Your email"
                  autoCapitalize="none"
                  autoComplete="email"
                  keyboardType="email-address"
                  onChangeText={(value) => { setEmail(value); setError(null) }}
                  placeholder="you@example.com"
                  placeholderTextColor="#8d939e"
                  style={styles.input}
                  maxLength={254}
                  value={email}
                />
                {error && <Text style={styles.error}>{error}</Text>}
                {error && signInRequired && <Pressable accessibilityRole="button" onPress={openSignIn} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>Sign in to continue</Text>
                </Pressable>}
                <Pressable accessibilityRole="button" disabled={isSubmitting} onPress={() => { void continueToPayment() }} style={[styles.primaryButton, isSubmitting && styles.primaryButtonDisabled]}>
                  <Text style={styles.primaryButtonText}>{isSubmitting ? 'Continuing…' : isLocalDemo ? 'Continue to payment preview' : 'Continue to secure payment'}</Text>
                </Pressable>
                {!isLocalDemo && <Text style={styles.legal}>
                  By continuing, you agree to Shogo’s{' '}
                  <Text accessibilityRole="link" onPress={() => { void Linking.openURL('https://shogo.ai/terms/') }} style={styles.legalLink}>Terms</Text>
                  {' '}and{' '}
                  <Text accessibilityRole="link" onPress={() => { void Linking.openURL('https://shogo.ai/privacy/') }} style={styles.legalLink}>Privacy Policy</Text>.
                </Text>}
              </View>
            )}

            {step === 'payment' && !isLocalDemo && trialStatusLoading && (
              <View style={styles.statusCard}>
                <Text style={styles.statusMark}>◌</Text>
                <Text style={styles.formTitle}>Checking your trial options…</Text>
                <Text style={styles.formCopy}>We’re making sure your Business trial goes to the right workspace.</Text>
              </View>
            )}

            {step === 'payment' && !isLocalDemo && !authLoading && !user && (
              <View style={styles.statusCard}>
                <Text style={styles.statusMark}>!</Text>
                <Text style={styles.formTitle}>Sign in to continue.</Text>
                <Text style={styles.formCopy}>Use the Shogo account for the email you entered to check trial eligibility and continue to secure payment.</Text>
                {error && <Text style={styles.error}>{error}</Text>}
                <Pressable accessibilityRole="button" onPress={openSignIn} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>Sign in to continue</Text>
                </Pressable>
              </View>
            )}

            {step === 'payment' && !isLocalDemo && emailSubmitted && user && !trialStatusLoading && !trialStatus && (
              <View style={styles.statusCard}>
                <Text style={styles.statusMark}>!</Text>
                <Text style={styles.formTitle}>We couldn’t check your trial options.</Text>
                {error && <Text style={styles.error}>{error}</Text>}
                <Pressable accessibilityRole="button" onPress={signInRequired
                  ? openSignIn
                  : () => { setError(null); setSignInRequired(false); setTrialStatusRetry((value) => value + 1) }} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>{signInRequired ? 'Sign in again' : 'Try again'}</Text>
                </Pressable>
              </View>
            )}

            {step === 'payment' && !isLocalDemo && !trialStatusLoading && trialStatus?.action === 'manage_existing_plan' && (
              <View style={styles.statusCard}>
                <Text style={styles.successMark}>✓</Text>
                <Text style={styles.formTitle}>You already have a Shogo plan.</Text>
                <Text style={styles.formCopy}>Your {trialStatus.plan.planId} plan for {trialStatus.workspace.name} is {trialStatus.plan.status}. Manage that plan instead of starting another Business trial.</Text>
                <Pressable accessibilityRole="button" onPress={() => openStudio(trialStatus.workspace.id)} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>Open Studio</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => openBilling(trialStatus.workspace.id)} style={styles.backButton}>
                  <Text style={styles.backButtonText}>View plan and billing</Text>
                </Pressable>
              </View>
            )}

            {step === 'payment' && !isLocalDemo && !trialStatusLoading && trialStatus?.action === 'ineligible' && (
              <View style={styles.statusCard}>
                <Text style={styles.statusMark}>!</Text>
                <Text style={styles.formTitle}>This Business trial isn’t available.</Text>
                <Text style={styles.formCopy}>{trialStatus.reason === 'existing_subscription'
                  ? 'This account has already used a paid plan. You can manage it from Billing.'
                  : trialStatus.reason === 'already_used'
                    ? 'This account has already used its Business trial. You can continue in Studio or manage your plan in Billing.'
                    : 'This account needs a review before another trial can start.'}</Text>
                {trialStatus.workspace && <Pressable accessibilityRole="button" onPress={() => openStudio(trialStatus.workspace?.id)} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>Open Studio</Text>
                </Pressable>}
                {trialStatus.workspace && <Pressable accessibilityRole="button" onPress={() => openBilling(trialStatus.workspace?.id)} style={styles.backButton}>
                  <Text style={styles.primaryButtonText}>Open plan and billing</Text>
                </Pressable>}
              </View>
            )}

            {step === 'payment' && (isLocalDemo || (!trialStatusLoading && (trialStatus?.action === 'select_workspace' || trialStatus?.action === 'create_workspace'))) && (
              <View>
                <Text style={styles.formTitle}>{isLocalDemo ? 'Payment preview' : 'Complete secure payment'}</Text>
                <Text style={styles.formCopy}>{isLocalDemo
                  ? 'This step simulates payment. No card information is collected.'
                  : `Your card will not be charged today. Stripe securely collects it and charges only when your ${BUSINESS_TRIAL_DAYS}-day trial ends.`}</Text>
                <View style={styles.secureRow}>
                  <Text style={styles.secureIcon}>⌁</Text>
                  <Text style={styles.secureText}>{isLocalDemo ? 'Payment simulation' : 'Secure card collection by Stripe'}</Text>
                </View>
                <Text style={styles.accountText}>{isLocalDemo ? 'Demo email' : 'Signed in as'} {activeEmail ?? email}</Text>
                {!isLocalDemo && user && <Pressable accessibilityRole="button" disabled={isSubmitting} onPress={() => { void useDifferentEmail() }} style={styles.backButton}>
                  <Text style={styles.backButtonText}>{isSubmitting ? 'Switching accounts…' : 'Use another email'}</Text>
                </Pressable>}
                {!isLocalDemo && trialStatus?.action === 'select_workspace' && (
                  <View style={styles.workspaceChoices}>
                    <Text style={styles.label}>Choose where your Business trial will apply</Text>
                    <Text style={styles.choiceCopy}>
                      {trialStatus.workspaces.some((workspace) => workspace.kind === 'personal')
                        && trialStatus.workspaces.some((workspace) => workspace.kind === 'team')
                        ? 'Your account has both personal and team workspaces. Choose whether this trial should be private to you or shared with your team.'
                        : 'Choose which workspace should receive this Business trial.'}
                    </Text>
                    {trialStatus.workspaces.map((workspace) => (
                      <Pressable
                        key={workspace.id}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selectedWorkspaceId === workspace.id }}
                        onPress={() => { setSelectedWorkspaceId(workspace.id); setError(null) }}
                        style={[styles.workspaceChoice, selectedWorkspaceId === workspace.id && styles.workspaceChoiceSelected]}
                      >
                        <View style={[styles.radio, selectedWorkspaceId === workspace.id && styles.radioSelected]} />
                        <View style={styles.workspaceChoiceDetails}>
                          <Text style={styles.workspaceChoiceText}>{businessTrialWorkspaceTitle(workspace)}</Text>
                          <Text style={styles.workspaceChoiceMeta}>{businessTrialWorkspaceDescription(workspace.kind)}</Text>
                        </View>
                      </Pressable>
                    ))}
                  </View>
                )}
                {!isLocalDemo && trialStatus?.action === 'create_workspace' && (
                  <Text style={styles.choiceCopy}>We’ll create a new Business workspace for this trial.</Text>
                )}
                {error && <Text style={styles.error}>{error}</Text>}
                {error && signInRequired && <Pressable accessibilityRole="button" onPress={openSignIn} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>Sign in again</Text>
                </Pressable>}
                <Pressable accessibilityRole="button" disabled={isSubmitting || signInRequired || (!isLocalDemo && trialStatus?.action === 'select_workspace' && !selectedWorkspaceId)} onPress={() => { void startTrial() }} style={[styles.primaryButton, (isSubmitting || signInRequired || (!isLocalDemo && trialStatus?.action === 'select_workspace' && !selectedWorkspaceId)) && styles.primaryButtonDisabled]}>
                  <Text style={styles.primaryButtonText}>{isSubmitting ? 'Opening Stripe…' : isLocalDemo ? 'Simulate successful payment' : `Start my free ${BUSINESS_TRIAL_DAYS}-day trial`}</Text>
                </Pressable>
                {!isLocalDemo && !user && !authLoading && <Pressable accessibilityRole="link" onPress={openSignIn} style={styles.backButton}>
                  <Text style={styles.backButtonText}>Sign in to continue</Text>
                </Pressable>}
              </View>
            )}

            {step === 'activating' && (
              <View style={styles.statusCard}>
                <Text style={styles.statusMark}>◌</Text>
                <Text style={styles.formTitle}>{trialConfirmed ? 'Finishing account setup…' : 'Activating your trial…'}</Text>
                <Text style={styles.formCopy}>{trialConfirmed
                  ? 'Your Business trial is confirmed. We’re getting Studio ready for you.'
                  : 'We’re checking your Business trial before opening Studio.'}</Text>
                {error && <Text style={styles.error}>{error}</Text>}
                {error && !user && !authLoading && <Pressable accessibilityRole="button" onPress={openSignIn} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>Sign in to continue</Text>
                </Pressable>}
                {error && user && <Pressable accessibilityRole="button" onPress={() => {
                  if (trialUnavailable) {
                    router.replace('/business-trial' as any)
                    return
                  }
                  setActivationRetry((value) => value + 1)
                }} style={styles.primaryButton}>
                  <Text style={styles.primaryButtonText}>{trialUnavailable ? 'Return to your account' : 'Try again'}</Text>
                </Pressable>}
                {error && user && !trialUnavailable && <Pressable accessibilityRole="link" onPress={() => openBilling()} style={styles.backButton}>
                  <Text style={styles.backButtonText}>Open plan and billing</Text>
                </Pressable>}
              </View>
            )}

            {step === 'active' && (
              <View style={styles.statusCard}>
                <Text style={styles.successMark}>✓</Text>
                <Text style={styles.formTitle}>{isLocalDemo ? 'Step 3: Start building' : 'Your Business trial is active.'}</Text>
                <Text style={styles.formCopy}>{isLocalDemo
                  ? `The demo reached the final step for ${activeEmail ?? 'your email'}. In the real flow, Studio opens after Stripe and Billing confirm the trial.`
                  : `You are signed in as ${activeEmail}. Your Business trial is active.${renewalLabel ? ` Your first charge is on ${renewalLabel} unless you cancel first.` : ' See Billing for the exact trial end date.'}`}</Text>
                {isLocalDemo ? (
                  <Text style={styles.previewResult}>Demo only. No active plan will appear in Billing until a real test or live Stripe Checkout completes.</Text>
                ) : (
                  <>
                    <Pressable accessibilityRole="button" onPress={() => openStudio()} style={styles.primaryButton}>
                      <Text style={styles.primaryButtonText}>Start building in Studio</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={() => openBilling()} style={styles.backButton}>
                      <Text style={styles.backButtonText}>View plan and billing</Text>
                    </Pressable>
                  </>
                )}
              </View>
            )}
          </View>
        </View>
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, minHeight: '100%', backgroundColor: '#ffffff', padding: 24 },
  shell: { width: '100%', maxWidth: 1120, alignSelf: 'center', paddingVertical: 18 },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 32 },
  brand: { color: '#16181d', fontSize: 25, fontWeight: '800', letterSpacing: -1.2 },
  brandNote: { color: '#6c727f', fontSize: 14, fontWeight: '600' },
  previewNotice: { backgroundColor: '#fff6e9', borderColor: '#f6d7aa', borderWidth: 1, borderRadius: 12, marginBottom: 28, padding: 12 },
  previewText: { color: '#7a4b13', fontSize: 13, lineHeight: 19 },
  previewResult: { color: '#7a4b13', fontSize: 13, lineHeight: 19, marginTop: 14 },
  content: { flexDirection: 'row', gap: 56, alignItems: 'flex-start' },
  contentNarrow: { flexDirection: 'column', gap: 28, alignItems: 'center' },
  narrowColumn: { flexGrow: 0, flexShrink: 0, flexBasis: 'auto', width: '100%' },
  offerColumn: { flex: 1, maxWidth: 470, paddingTop: 34 },
  checkoutColumn: { backgroundColor: '#ffffff', borderColor: '#e5e7eb', borderWidth: 1, borderRadius: 20, flex: 1, maxWidth: 470, padding: 28, shadowColor: '#101828', shadowOpacity: 0.08, shadowRadius: 20, shadowOffset: { width: 0, height: 8 } },
  eyebrow: { color: '#e85d20', fontSize: 12, fontWeight: '800', letterSpacing: 1.1, marginBottom: 13 },
  title: { color: '#15171c', fontSize: 44, fontWeight: '800', letterSpacing: -1.8, lineHeight: 48 },
  description: { color: '#59606d', fontSize: 17, lineHeight: 26, marginTop: 18 },
  features: { gap: 15, marginTop: 30 },
  featureRow: { alignItems: 'center', flexDirection: 'row', gap: 11 },
  check: { backgroundColor: '#ecfdf3', borderRadius: 12, color: '#067647', fontSize: 13, fontWeight: '900', height: 24, lineHeight: 24, overflow: 'hidden', textAlign: 'center', width: 24 },
  featureText: { color: '#353944', fontSize: 15, fontWeight: '600' },
  priceCard: { backgroundColor: '#f7f8fa', borderColor: '#e7e9ee', borderWidth: 1, borderRadius: 16, marginTop: 34, padding: 20 },
  priceLabel: { color: '#59606d', fontSize: 14, fontWeight: '700' },
  price: { color: '#15171c', fontSize: 32, fontWeight: '800', letterSpacing: -1, marginTop: 5 },
  priceUnit: { color: '#667085', fontSize: 15, fontWeight: '600' },
  priceFinePrint: { color: '#667085', fontSize: 13, lineHeight: 19, marginTop: 8 },
  steps: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 34 },
  stepItem: { alignItems: 'center', flex: 1, gap: 7 },
  stepDot: { alignItems: 'center', backgroundColor: '#f0f1f3', borderRadius: 14, height: 28, justifyContent: 'center', width: 28 },
  stepDotActive: { backgroundColor: '#1f2937' },
  stepDotText: { color: '#747b88', fontSize: 12, fontWeight: '800' },
  stepDotTextActive: { color: '#ffffff' },
  stepLabel: { color: '#8a919e', fontSize: 11, fontWeight: '600', textAlign: 'center' },
  stepLabelActive: { color: '#20242b' },
  formTitle: { color: '#17191f', fontSize: 26, fontWeight: '800', letterSpacing: -0.6 },
  formCopy: { color: '#68707d', fontSize: 14, lineHeight: 21, marginTop: 9 },
  label: { color: '#363b45', fontSize: 13, fontWeight: '700', marginBottom: 8, marginTop: 25 },
  input: { borderColor: '#d7dae1', borderRadius: 10, borderWidth: 1, color: '#17191f', fontSize: 16, height: 48, paddingHorizontal: 13 },
  secureRow: { alignItems: 'center', backgroundColor: '#f4f7fb', borderRadius: 10, flexDirection: 'row', gap: 7, marginTop: 20, padding: 11 },
  secureIcon: { color: '#3b5ccc', fontSize: 18, fontWeight: '800' },
  secureText: { color: '#40506d', fontSize: 13, fontWeight: '700' },
  accountText: { color: '#59606d', fontSize: 14, fontWeight: '600', marginTop: 20 },
  workspaceChoices: { marginTop: 20 },
  choiceCopy: { color: '#68707d', fontSize: 13, lineHeight: 19, marginTop: 7 },
  workspaceChoice: { alignItems: 'center', borderColor: '#d7dae1', borderRadius: 10, borderWidth: 1, flexDirection: 'row', gap: 10, marginTop: 10, minHeight: 48, paddingHorizontal: 13 },
  workspaceChoiceSelected: { backgroundColor: '#fff6f1', borderColor: '#e85d20' },
  workspaceChoiceDetails: { flex: 1, gap: 2 },
  workspaceChoiceText: { color: '#252932', fontSize: 14, fontWeight: '700' },
  workspaceChoiceMeta: { color: '#68707d', fontSize: 12, lineHeight: 16 },
  radio: { borderColor: '#a6acb7', borderRadius: 8, borderWidth: 1, height: 16, width: 16 },
  radioSelected: { backgroundColor: '#e85d20', borderColor: '#e85d20', borderWidth: 4 },
  error: { color: '#b42318', fontSize: 13, fontWeight: '600', marginTop: 10 },
  primaryButton: { alignItems: 'center', backgroundColor: '#e85d20', borderRadius: 10, marginTop: 24, minHeight: 50, justifyContent: 'center', paddingHorizontal: 18 },
  primaryButtonDisabled: { opacity: 0.65 },
  primaryButtonText: { color: '#ffffff', fontSize: 15, fontWeight: '800' },
  legal: { color: '#8a919e', fontSize: 11, lineHeight: 16, marginTop: 14, textAlign: 'center' },
  legalLink: { color: '#59606d', textDecorationLine: 'underline' },
  backButton: { alignItems: 'center', marginTop: 16, padding: 6 },
  backButtonText: { color: '#59606d', fontSize: 14, fontWeight: '700' },
  statusCard: { alignItems: 'center', paddingVertical: 42 },
  statusMark: { color: '#e85d20', fontSize: 44, lineHeight: 50 },
  successMark: { alignItems: 'center', backgroundColor: '#dcfae6', borderRadius: 28, color: '#067647', fontSize: 30, fontWeight: '800', height: 56, lineHeight: 56, marginBottom: 16, overflow: 'hidden', textAlign: 'center', width: 56 },
})
