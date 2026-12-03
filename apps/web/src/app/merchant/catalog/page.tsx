import type { ReactElement } from 'react';
import { MerchantCatalog } from '../../../components/merchant/MerchantCatalog';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return <><section className="page-head"><h1><CommerceText messageKey="merchant.nav.catalog" /></h1></section><MerchantCatalog /></>;
}
