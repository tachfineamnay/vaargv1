import { createHmac } from 'node:crypto';

type CommercialLine = {
  quantity: number;
  attributes: { key: string; value: string }[];
  merchandise: { id: string; price: { amount: string; currencyCode: string } };
};
export function normalizeCartAmount(amount: string): string {
  const [whole, fraction = ''] = amount.split('.');
  return `${whole!.replace(/^0+(?=\d)/, '')}.${fraction.replace(/0+$/, '')}`;
}
/** Full commercial line vector, independent of provider-assigned new line IDs.
 * Keyed and bound to the owning cart revision; never accepts a shopper digest. */
export function cartEffectDigest(
  key: Buffer,
  binding: {
    storeId: string;
    sessionId: string;
    country: string;
    language: string;
    currency: string;
    cartLinkId: string;
    version: number;
  },
  lines: CommercialLine[],
): string {
  const vector = lines
    .map((line) =>
      JSON.stringify({
        variant: line.merchandise.id,
        quantity: line.quantity,
        attributes: line.attributes
          .map((a) => [a.key, a.value])
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        amount: normalizeCartAmount(line.merchandise.price.amount),
        currency: line.merchandise.price.currencyCode,
      }),
    )
    .sort();
  return createHmac('sha256', key).update(JSON.stringify({ binding, vector })).digest('hex');
}
export function validateCheckoutUrl(raw: string, allowedHosts: readonly string[]): string | null {
  try {
    const url = new URL(raw);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      !allowedHosts.includes(url.hostname) ||
      !allowedHosts.every((host) => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host))
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}
