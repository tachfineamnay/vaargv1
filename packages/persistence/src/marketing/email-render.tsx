import * as React from 'react';
import { Body, Button, Container, Head, Heading, Hr, Html, Preview, Section, Text } from '@react-email/components';
import { render } from '@react-email/render';
import { type CampaignContentBlock, type VerifiedProductClaim } from '@vaarg/shared';

/**
 * FL11 structured, safe email rendering (React Email). Content arrives as
 * validated structured blocks — React escapes all text, so scripts and event
 * handlers cannot exist; CTA paths are schema-validated same-origin paths
 * rendered against the storefront origin; product claims render from the
 * verified catalog snapshot only (no free-text offers). No external images,
 * no open/click tracking pixels: the only outbound link is the login-free
 * unsubscribe URL. A plain-text alternative is always produced.
 */

const LABELS = {
  en: { view: 'View in store', price: 'Price', unavailable: 'Currently unavailable', footer: 'You are receiving this email because you opted in to our newsletter.', unsubscribe: 'Unsubscribe', sentBy: 'Sent by' },
  fr: { view: 'Voir en boutique', price: 'Prix', unavailable: 'Actuellement indisponible', footer: 'Vous recevez cet e-mail car vous êtes abonné à notre lettre.', unsubscribe: 'Se désabonner', sentBy: 'Envoyé par' },
  de: { view: 'Im Shop ansehen', price: 'Preis', unavailable: 'Derzeit nicht verfügbar', footer: 'Sie erhalten diese E-Mail, weil Sie unseren Newsletter abonniert haben.', unsubscribe: 'Abbestellen', sentBy: 'Gesendet von' },
} as const;

export type CampaignEmailLanguage = keyof typeof LABELS;

export interface CampaignEmailInput {
  subject: string;
  preheader: string;
  blocks: CampaignContentBlock[];
  productClaims: VerifiedProductClaim[];
  language: CampaignEmailLanguage;
  storefrontOrigin: string;
  unsubscribeUrl: string;
  /** Bounded preview/test-send label rendered above the content (never recipient PII). */
  previewRecipientLabel?: string;
}

function Money({ amount, currency }: { amount: string; currency: string }) {
  return (
    <Text style={{ margin: 0, fontSize: 13, color: '#374151' }}>
      {amount} {currency}
    </Text>
  );
}

function Blocks({ blocks, claims, language, storefrontOrigin }: { blocks: CampaignContentBlock[]; claims: VerifiedProductClaim[]; language: CampaignEmailLanguage; storefrontOrigin: string }) {
  const labels = LABELS[language];
  const nodes: React.ReactNode[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      nodes.push(
        <Text key={`p-${nodes.length}`} style={{ margin: '0 0 16px', fontSize: 15, lineHeight: '22px', color: '#111827' }}>
          {block.text}
        </Text>,
      );
    } else if (block.kind === 'heading') {
      nodes.push(
        <Heading key={`h-${nodes.length}`} as="h3" style={{ margin: '24px 0 8px', fontSize: 17, color: '#111827' }}>
          {block.text}
        </Heading>,
      );
    } else if (block.kind === 'productList') {
      for (const gid of block.productGids) {
        const claim = claims.find((c) => c.productGid === gid);
        if (!claim) continue; // never render an unverified claim
        nodes.push(
          <Section key={`pr-${nodes.length}-${gid}`} style={{ margin: '0 0 16px', padding: '12px 16px', border: '1px solid #e5e7eb', borderRadius: 8 }}>
            <Text style={{ margin: 0, fontSize: 15, fontWeight: 600, color: '#111827' }}>{claim.title}</Text>
            {claim.availableForSale ? (
              <Money amount={claim.price} currency={claim.currency} />
            ) : (
              <Text style={{ margin: 0, fontSize: 13, color: '#6b7280' }}>{labels.unavailable}</Text>
            )}
            <Button
              href={`${storefrontOrigin}/products/${claim.handle}`}
              style={{ marginTop: 8, padding: '8px 14px', backgroundColor: '#111827', color: '#ffffff', borderRadius: 6, fontSize: 13, textDecoration: 'none' }}
            >
              {labels.view}
            </Button>
          </Section>,
        );
      }
    } else {
      nodes.push(
        <Button key={`cta-${nodes.length}`} href={`${storefrontOrigin}${block.path}`} style={{ margin: '8px 0 20px', padding: '10px 18px', backgroundColor: '#111827', color: '#ffffff', borderRadius: 6, fontSize: 14, textDecoration: 'none' }}>
          {block.label}
        </Button>,
      );
    }
  }
  return <>{nodes}</>;
}

function TextBlocks({ blocks, claims, language, storefrontOrigin }: { blocks: CampaignContentBlock[]; claims: VerifiedProductClaim[]; language: CampaignEmailLanguage; storefrontOrigin: string }) {
  const labels = LABELS[language];
  const lines: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph' || block.kind === 'heading') lines.push(block.text);
    else if (block.kind === 'productList') {
      for (const gid of block.productGids) {
        const claim = claims.find((c) => c.productGid === gid);
        if (!claim) continue;
        lines.push(`- ${claim.title} — ${claim.availableForSale ? `${claim.price} ${claim.currency}` : labels.unavailable} (${storefrontOrigin}/products/${claim.handle})`);
      }
    } else lines.push(`${block.label}: ${storefrontOrigin}${block.path}`);
  }
  return <>{lines.join('\n')}</>;
}

export interface RenderedCampaignEmail {
  html: string;
  text: string;
  subject: string;
}

export async function renderCampaignEmail(input: CampaignEmailInput): Promise<RenderedCampaignEmail> {
  const labels = LABELS[input.language] ?? LABELS.en;
  const safeClaims = input.productClaims.slice(0, 12);
  const html = await render(
    <Html lang={input.language}>
      <Head />
      {input.preheader ? <Preview>{input.preheader}</Preview> : null}
      <Body style={{ margin: 0, padding: '24px 12px', backgroundColor: '#f8fafc', fontFamily: 'Helvetica, Arial, sans-serif' }}>
        <Container style={{ maxWidth: 560, margin: '0 auto', backgroundColor: '#ffffff', borderRadius: 12, padding: '28px 32px' }}>
          {input.previewRecipientLabel ? (
            <Text style={{ margin: '0 0 16px', fontSize: 12, color: '#6b7280' }}>{input.previewRecipientLabel}</Text>
          ) : null}
          <Blocks blocks={input.blocks} claims={safeClaims} language={input.language} storefrontOrigin={input.storefrontOrigin} />
          <Hr style={{ margin: '24px 0 12px', borderColor: '#e5e7eb' }} />
          <Text style={{ margin: 0, fontSize: 12, color: '#6b7280' }}>{labels.footer}</Text>
          <a href={input.unsubscribeUrl} style={{ fontSize: 12, color: '#2563eb' }}>
            {labels.unsubscribe}
          </a>
        </Container>
      </Body>
    </Html>,
    { plainText: false },
  );
  const textLines = [input.subject, '', await render(<TextBlocks blocks={input.blocks} claims={safeClaims} language={input.language} storefrontOrigin={input.storefrontOrigin} />, { plainText: true }), '', labels.footer, `${labels.unsubscribe}: ${input.unsubscribeUrl}`];
  return { html: String(html), text: textLines.join('\n').trim() + '\n', subject: input.subject };
}

/** Campaign-safe store origin: only https origins are ever embedded in email. */
export function safeStorefrontOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, '');
  return /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(trimmed) ? trimmed : '';
}
