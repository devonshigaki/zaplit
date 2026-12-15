'use client'

import { useEffect } from 'react'

const ENV_POSTHOG_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY || ''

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

    const w = window as any
    if (w.__zpPosthogInit) return
    w.__zpPosthogInit = true

    const ph = (w.posthog = w.posthog || [])
    if (!ph.__SV) {
      ph._i = ph._i || []
      ph.init = function (token: string, config?: Record<string, unknown>, name?: string) {
        const target = name ? (ph[name] = []) : ph
        target.people = target.people || []
        for (const m of [
          'capture',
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
        ph._i.push([token, config, name || 'posthog'])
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
