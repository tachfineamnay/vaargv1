import type { ReactElement } from 'react';
import { CampaignList } from '../../../components/merchant/CampaignStudio';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('campaign.nav')}</h1>
      </section>
      <CampaignList />
    </>
  );
}
