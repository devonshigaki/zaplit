'use client'

import { useEffect } from 'react'

type PostHogQueueFn = {
  init: (token: string, config?: Record<string, unknown>, name?: string) => void
  capture?: (event: string, properties?: Record<string, unknown>) => void
  captureException?: (error: unknown, properties?: Record<string, unknown>) => void
  __SV?: number
  _i?: unknown[]
  people?: unknown[]
  [key: string]: unknown
} & unknown[]

type PostHogWindow = Window & {
  posthog?: PostHogQueueFn
  __zpPosthogInit?: boolean
  __zpPosthogSdkLoaded?: boolean
}

const ENV_POSTHOG_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY || ''

export function capturePostHogEvent(
  event: string,
  properties?: Record<string, unknown>
): void {
  if (typeof window === 'undefined') return
  const ph = (window as PostHogWindow).posthog
  ph?.capture?.(event, properties)
}

export function capturePostHogException(
  error: unknown,
  properties?: Record<string, unknown>
): void {
  if (typeof window === 'undefined') return
  const ph = (window as PostHogWindow).posthog
  ph?.captureException?.(error, properties)
}

export function PostHogTracker() {
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      return
    }
    const metaKey =
      document.querySelector('meta[name="posthog-api-key"]')?.getAttribute('content') || ''
    const apiKey = (metaKey || ENV_POSTHOG_KEY).trim()
    if (!apiKey) return

    const w = window as PostHogWindow
    if (w.__zpPosthogInit) return
    w.__zpPosthogInit = true

    const ph: PostHogQueueFn =
      w.posthog ?? Object.assign([], { init: () => {} } as unknown as PostHogQueueFn)
    w.posthog = ph
    if (!ph.__SV) {
      ph._i = ph._i || []
      ph.init = function (token: string, config?: Record<string, unknown>, name?: string) {
        const target = name ? ((ph[name] = [] as unknown as PostHogQueueFn)) : ph
        target.people = target.people || []
        for (const m of [
          'capture',
          'captureException',
          'identify',
          'alias',
          'set_config',
          'register',
          'opt_out_capturing',
          'opt_in_capturing',
          'reset',
        ]) {
          target[m] = (...args: unknown[]) => target.push([m, ...args])
        }
        ph._i?.push([token, config, name || 'posthog'])
      }
      ph.__SV = 1.2
    }

    ph.init(apiKey, {
      api_host: '/_zp_t',
      ui_host: 'https://us.posthog.com',
      persistence: 'localStorage',
      person_profiles: 'identified_only',
      capture_pageview: true,
      capture_pageleave: true,
      capture_exceptions: true,
      autocapture: true,
      disable_session_recording: true,
    })

    if (!w.__zpPosthogSdkLoaded) {
      w.__zpPosthogSdkLoaded = true
      const script = document.createElement('script')
      script.type = 'text/javascript'
      script.async = true
      script.src = '/_zp_t/static/array.js'
      const first = document.getElementsByTagName('script')[0]
      first?.parentNode?.insertBefore(script, first)
    }
  }, [])

  return null
}
