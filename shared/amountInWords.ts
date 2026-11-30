// Amount in words, Indian numbering (thousand, lakh, crore).
const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const below100 = (n: number) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? " " + ONES[n % 10] : ""}`);
const below1000 = (n: number) => {
  const h = Math.floor(n / 100), r = n % 100;
  return [h ? `${ONES[h]} Hundred` : "", r ? below100(r) : ""].filter(Boolean).join(" ");
};
function wholeInWords(n: number): string {
  if (n === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000); n %= 10000000;
  const lakh = Math.floor(n / 100000); n %= 100000;
  const thousand = Math.floor(n / 1000); n %= 1000;
  if (crore) parts.push(`${wholeInWords(crore)} Crore`);
  if (lakh) parts.push(`${below100(lakh)} Lakh`);
  if (thousand) parts.push(`${below100(thousand)} Thousand`);
  if (n) parts.push(below1000(n));
  return parts.join(" ");
}
/** "Rupees One Lakh Seventy Five Thousand One Hundred Ninety Five Only" (rounded to the rupee) */
export function rupeesInWords(amount: number): string {
  return `Rupees ${wholeInWords(Math.round(Math.abs(Number(amount) || 0)))} Only`;
}
/** "Rs. 1,75,195/- (Rupees One Lakh … Only)" — the "Passed for payment" amount (gross wages) of a muster roll */
export function passedAmountText(amount: number): string {
  const n = Math.round(Number(amount) || 0);
  return `Rs. ${n.toLocaleString("en-IN")}/- (${rupeesInWords(n)})`;
}
