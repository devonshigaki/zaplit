'use client'

import Image from 'next/image'

// Logo.dev token - should be moved to environment variable for production
// This is a public token but should still be externalized
const LOGO_TOKEN = process.env.NEXT_PUBLIC_LOGO_TOKEN || ''

const integrations = [
  { name: 'Twenty CRM', category: 'CRM', domain: 'twenty.com' },
  { name: 'Documenso', category: 'Agreements', domain: 'documenso.com' },
  { name: 'Cal.com', category: 'Scheduling', domain: 'cal.com' },
  { name: 'Stripe', category: 'Billing', domain: 'stripe.com' },
  { name: 'Apollo.io', category: 'Enrichment', domain: 'apollo.io' },
  { name: 'PostHog', category: 'Analytics', domain: 'posthog.com' },
  { name: 'GitHub', category: 'Engineering', domain: 'github.com' },
  { name: 'libSQL / Turso', category: 'Protocol DB', domain: 'turso.tech' },
  { name: 'Brevo', category: 'Deliverability', domain: 'brevo.com' },
  { name: 'OpenAlex', category: 'Research', domain: 'openalex.org' },
  { name: 'Cloudflare', category: 'Edge & DNS', domain: 'cloudflare.com' },
  { name: 'FreshProtocol', category: 'DID & Anchors', domain: 'freshprotocol.org' },
]

function IntegrationCard({
  name,
  category,
  domain,
}: {
  name: string
  category: string
  domain: string
}) {
  const logoSrc = `https://img.logo.dev/${domain}?token=${LOGO_TOKEN}`

  return (
    <div className="aspect-square bg-card border border-border rounded-xl flex flex-col items-center justify-center p-4 hover:border-muted-foreground transition-colors">
      <div className="w-12 h-12 rounded-2xl bg-secondary flex items-center justify-center mb-3 overflow-hidden">
        <Image
          src={logoSrc}
          alt={`${name} logo`}
          width={48}
          height={48}
          className="w-full h-full object-contain p-1 rounded-2xl"
          loading="lazy"
        />
      </div>
      <p className="text-xs font-medium text-center leading-tight">{name}</p>
      <p className="text-xs text-muted-foreground mt-0.5">{category}</p>
    </div>
  )
}

export function IntegrationsSection() {
  return (
    <section className="py-32 border-t border-border">
      <div className="max-w-7xl mx-auto px-6">
        {/* Section Header */}
        <div className="text-center max-w-2xl mx-auto mb-16">
          <p className="text-xs font-mono text-muted-foreground uppercase tracking-wider mb-4">
            Integrations
          </p>
          <h2 className="text-4xl md:text-5xl font-serif italic mb-6 text-balance">
            Connect to everything
          </h2>
          <p className="text-lg text-muted-foreground leading-relaxed">
            Built-in MCP &amp; webhook connectors across your CRM, signing, scheduling, billing, mail, and FreshProtocol storage layers—deployable in Kubernetes or as a self-hosted single binary.
          </p>
        </div>

        {/* Integrations Grid */}
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-4 mb-16">
          {integrations.map((integration) => (
            <IntegrationCard key={integration.name} {...integration} />
          ))}
        </div>

        {/* Stats */}
        <div className="grid grid-cols-3 gap-6 max-w-3xl mx-auto mb-12">
          <div className="text-center">
            <p className="text-4xl font-mono font-medium">7</p>
            <p className="text-sm text-muted-foreground">Daily HITL Reports</p>
          </div>
          <div className="text-center">
            <p className="text-4xl font-mono font-medium">100%</p>
            <p className="text-sm text-muted-foreground">Self-Hostable</p>
          </div>
          <div className="text-center">
            <p className="text-4xl font-mono font-medium">0</p>
            <p className="text-sm text-muted-foreground">Unauthorized Sends</p>
          </div>
        </div>

        {/* View All Link */}
        <div className="text-center">
          <a 
            href="https://app.zaplit.com" 
            className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            Launch Control Plane
            <span aria-hidden="true">→</span>
          </a>
        </div>
      </div>
    </section>
  )
}
