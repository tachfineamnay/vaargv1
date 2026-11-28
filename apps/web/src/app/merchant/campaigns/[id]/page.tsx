import type { ReactElement } from 'react';
import { CampaignDetailView } from '../../../../components/merchant/CampaignStudio';
import { t } from '../../../../lib/i18n';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-fA-F-]{36}$/;

export default async function Page({ params }: { params: Promise<{ id: string }> }): Promise<ReactElement> {
  const { id } = await params;
  if (!UUID.test(id)) {
    return (
      <section className="page-head">
        <h1>{t('campaign.nav')}</h1>
      </section>
    );
  }
  return (
    <>
      <section className="page-head">
        <h1>{t('campaign.nav')}</h1>
      </section>
      <CampaignDetailView campaignId={id.toLowerCase()} />
    </>
  );
}
