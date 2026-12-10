const offerPriceFormatter = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

export const formatOfferPrice = (price: number) => offerPriceFormatter.format(price);

export function parseOfferPrice(input: string): number | null {
  const value = input.trim();
  const colombianPrice = /^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{1,2})?$/;
  const dotDecimal = /^\d+\.\d{1,2}$/;
  if (!colombianPrice.test(value) && !dotDecimal.test(value)) return null;

  const price = Number(dotDecimal.test(value) ? value : value.replace(/\./g, '').replace(',', '.'));
  return isValidOfferPrice(price) ? price : null;
}

export function isValidOfferPrice(price: number | null | undefined, budget = 0): price is number {
  if (typeof price !== 'number' || price <= 0) return false;
  const cents = Math.round(price * 100);
  return Number.isSafeInteger(cents) && cents / 100 === price && (!(budget > 0) || price <= budget);
}
