"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { useFormSubmission } from "@/lib/form-submission"

export function BlogNewsletterForm() {
  const [email, setEmail] = useState("")
  const [status, setStatus] = useState<string | null>(null)
  const { submitForm, isSubmitting } = useFormSubmission()

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setStatus(null)
    const res = await submitForm({
      formType: "newsletter",
      data: { email },
      metadata: { url: typeof window !== "undefined" ? window.location.href : "" },
    })
    if (res.success) {
      setEmail("")
      setStatus("Subscribed.")
    } else {
      setStatus(res.error || "Subscription failed. Please try again.")
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3 max-w-md mx-auto" aria-label="Newsletter subscription">
      <div className="flex flex-col sm:flex-row gap-3">
        <label htmlFor="newsletter-email" className="sr-only">Email address</label>
        <input
          id="newsletter-email"
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="your@email.com"
          className="flex-1 px-4 py-2 rounded-lg bg-secondary border border-border text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-foreground"
          aria-required="true"
        />
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? "Subscribing..." : "Subscribe"}
        </Button>
      </div>
      {status && <p className="text-xs text-muted-foreground">{status}</p>}
    </form>
  )
}
