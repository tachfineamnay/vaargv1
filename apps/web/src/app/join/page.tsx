import type { Metadata } from 'next';
import { AcceptMerchantInvitation } from '../../components/merchant/MerchantInvitations';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'VAARG Invitation', robots: { index: false, follow: false }, referrer: 'no-referrer' };
export default function Page() { return <AcceptMerchantInvitation />; }
