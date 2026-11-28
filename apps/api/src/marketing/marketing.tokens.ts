/** FL11 concurrency keys for marketing workflows (per store + campaign). */
export function marketingCampaignConcurrencyKey(storeId: string, campaignId: string): string {
  return `store:${storeId}:campaign:${campaignId}`;
}
