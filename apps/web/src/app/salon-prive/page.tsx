import type { ReactElement } from 'react';
import { PersonalShopperDrawer } from '../../components/PersonalShopperDrawer';

export default function SalonPrivePage(): ReactElement {
  return <section className="salon-prive"><h1>Salon Privé</h1><PersonalShopperDrawer embedded /></section>;
}
