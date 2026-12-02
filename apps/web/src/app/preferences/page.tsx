import type { ReactElement } from 'react';
import { PreferencesPanel } from '../../components/PreferencesPanel';
import { CommerceText } from '../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function PreferencesPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="prefs.title" /></h1>
      </section>
      <PreferencesPanel />
    </>
  );
}
