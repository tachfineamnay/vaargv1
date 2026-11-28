import type { ReactElement } from 'react';
import { SegmentWorkspace } from '../../../components/merchant/SegmentWorkspace';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('merchant.nav.segments')}</h1>
      </section>
      <SegmentWorkspace />
    </>
  );
}
