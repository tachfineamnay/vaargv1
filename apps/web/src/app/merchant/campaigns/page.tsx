import type { ReactElement } from 'react';
import { CampaignList } from '../../../components/merchant/CampaignStudio';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="campaign.nav" /></h1>
      </section>
      <CampaignList />
    </>
  );
}
