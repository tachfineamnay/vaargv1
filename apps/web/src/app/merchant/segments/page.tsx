import type { ReactElement } from 'react';
import { SegmentWorkspace } from '../../../components/merchant/SegmentWorkspace';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="merchant.nav.segments" /></h1>
      </section>
      <SegmentWorkspace />
    </>
  );
}
