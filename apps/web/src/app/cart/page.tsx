'use client';
import { CartProposals } from '../../components/CartProposals';
import { CartContents } from '../../components/Cart';
import { useCommerceI18n } from '../../components/useCommerceI18n';
export default function CartPage() {
  const { t } = useCommerceI18n();
  return (
    <div className="section">
      <h1>{t('cart.title')}</h1>
      <CartContents />
      <CartProposals />
    </div>
  );
}
