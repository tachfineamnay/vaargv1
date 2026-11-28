import { CartProposals } from '../../components/CartProposals';
import { CartContents } from '../../components/Cart';
import { t } from '../../lib/i18n';
export default function CartPage() {
  return (
    <div className="section">
      <h1>{t('cart.title')}</h1>
      <CartContents />
      <CartProposals />
    </div>
  );
}
