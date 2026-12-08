// Shows whether a wage / fund staff bank account number has the digit count of its bank.
// Rules come from /api/bank-branches (accountDigits on each row); logic is shared with the server.
import { useQuery } from "@tanstack/react-query";
import { accountDigitsError, bankKey } from "@shared/wagePayroll";

type Row = { bankName: string; accountDigits?: number[] };

function useRules(bankName?: string): Record<string, number[]> {
  const { data } = useQuery<Row[]>({ queryKey: ["/api/bank-branches"] });
  const rules: Record<string, number[]> = {};
  for (const r of data || []) {
    if (r.accountDigits && r.accountDigits.length) rules[bankKey(r.bankName)] = r.accountDigits;
  }
  void bankName;
  return rules;
}

/** Error text when the account number does not fit the bank's digits, else null. */
export function useAccountDigitsError(account?: string, bankName?: string): string | null {
  const rules = useRules(bankName);
  if (!account || !account.trim() || !bankName || !bankName.trim()) return null;
  return accountDigitsError(account, bankName, rules);
}

export function AccountDigitsHint({ account, bankName }: { account?: string; bankName?: string }) {
  const rules = useRules(bankName);
  if (!account || !account.trim() || !bankName || !bankName.trim()) return null;
  const err = accountDigitsError(account, bankName, rules);
  if (err) return <p className="text-xs text-red-600 dark:text-red-400 mt-1">{err}</p>;
  if (rules[bankKey(bankName)]) {
    const n = account.replace(/\s+/g, "").length;
    return <p className="text-xs text-green-700 dark:text-green-400 mt-1">✓ {n} digits</p>;
  }
  return null;
}
