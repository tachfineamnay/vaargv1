'use client';
import { CartProposals } from '../../components/CartProposals';
import { CartContents } from '../../components/Cart';
import { useCommerceI18n } from '../../components/useCommerceI18n';

export default function CartPage() {
  const { t } = useCommerceI18n();
  return <div className="flex flex-col gap-gutter-xl pt-gutter-xl pb-20">
    <h1 className="font-display text-display-md font-bold text-espresso">{t('cart.title')}</h1>
    <CartContents layout="checkout" />
    <div className="rounded-xl bg-light-surface-container-low border border-light-outline-variant p-gutter-xl"><CartProposals /></div>
  </div>;
}
