import type { ReactElement } from 'react';
import Link from 'next/link';
import type { StorefrontError, StorefrontErrorKind } from '../lib/errors';
import type { MessageKey } from '../lib/i18n';
import { CommerceText } from './CommerceText';

const KIND_COPY: Record<StorefrontErrorKind, MessageKey> = {
  network: 'error.network',
  timeout: 'error.timeout',
  invalid_response: 'error.invalidResponse',
  invalid_host: 'error.invalidHost',
  unknown_storefront: 'error.unknownStorefront',
  not_configured: 'error.notConfigured',
  bad_request: 'error.badRequest',
  unauthorized: 'error.unauthorized',
  forbidden: 'error.forbidden',
  not_found: 'error.notFound',
  conflict: 'error.conflict',
  unprocessable: 'error.unprocessable',
  unavailable: 'error.unavailable',
  internal: 'error.internal',
};

export interface ErrorStateInput {
  kind: StorefrontErrorKind;
  message: string;
  requestId?: string | undefined;
}

/** Accepts a StorefrontError or a plain structural equivalent (error boundaries). */
export function ErrorState({
  error,
  retryHref,
}: {
  error: StorefrontError | ErrorStateInput;
  retryHref?: string | undefined;
}): ReactElement {
  const kind: StorefrontErrorKind = error.kind;
  const requestId = 'requestId' in error ? error.requestId : undefined;
  return (
    <section className="state state--error" data-testid="error-state" data-kind={kind} role="alert">
      <h2><CommerceText messageKey="error.title" /></h2>
      <p data-testid="error-copy"><CommerceText messageKey={KIND_COPY[kind] ?? 'error.internal'} /></p>
      {requestId ? (
        <p className="state__meta">
          <CommerceText messageKey="error.requestId" />: {requestId}
        </p>
      ) : null}
      {retryHref ? (
        <Link className="btn" href={retryHref}>
          <CommerceText messageKey="common.retry" />
        </Link>
      ) : null}
    </section>
  );
}
