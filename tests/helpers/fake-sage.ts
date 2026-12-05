// A stand-in for the Sage client in tests of the wages code: it holds a list of
// Other Payments, answers the reads the code makes, and records what is posted.

const NAMES: Record<number, string> = {
  7000: 'Club house Wages', 7010: 'Course Wages', 7810: 'Cleaning', 7500: 'Sundry Expenses', 7502: 'Telephone', 2202: 'VAT Liability',
};

/** An Other Payment as Sage returns it with attributes=all. Lines are [nominal code, pounds]. */
export function sagePayment(id: string, date: string, reference: string, lines: [number, number][]) {
  const total = lines.reduce((sum, [, amount]) => sum + Math.round(amount * 100), 0) / 100;
  return {
    id, date, reference, displayed_as: reference, total_amount: String(total), editable: true,
    transaction_type: { id: 'OTHER_PAYMENT' },
    bank_account: { id: 'bank-1200', displayed_as: 'Bank Current (1200)' },
    payment_lines: lines.map(([nominal, amount]) => ({
      ledger_account: { id: `ledger-${nominal}`, displayed_as: `${NAMES[nominal] ?? 'Other'} (${nominal})` },
      total_amount: String(amount), net_amount: String(amount), tax_amount: '0.0', tax_rate: { id: 'GB_NO_TAX' },
    })),
  };
}

export function fakeSage(held: any[] = [], options: { role?: 'live' | 'test'; ledgers?: number[] } = {}) {
  const role = options.role ?? 'live';
  const ledgers = options.ledgers ?? [7000, 7010, 7810];
  const state = {
    held: [...held],
    posted: [] as { path: string; body: any }[],
    readFails: false,
    failOn: null as null | ((body: any) => boolean),
  };
  const getAll = async (path: string, params: Record<string, string> = {}) => {
    if (state.readFails) throw new Error(`Sage API ${path} failed (503): unavailable`);
    if (path === '/ledger_accounts') return ledgers.map(nominal => ({ id: `ledger-${nominal}`, nominal_code: nominal, displayed_as: `${NAMES[nominal]} (${nominal})` }));
    if (path === '/bank_accounts') return [{ id: 'bank-1200', displayed_as: 'Bank Current (1200)' }, { id: 'bank-1230', displayed_as: 'Money In Till (1230)' }];
    if (path === '/other_payments') return state.held.filter(p => p.date >= params.from_date && p.date <= params.to_date);
    throw new Error(`fakeSage: unexpected read ${path}`);
  };
  const reader = { role, getAll, post: async () => { throw new Error('Sage writes are disabled for this client'); } };
  const writer = {
    role, getAll,
    post: async (path: string, body: any) => {
      if (state.failOn?.(body)) throw new Error(`Sage POST ${path} failed (500): boom`);
      state.posted.push({ path, body });
      const id = `new-${state.posted.length}`;
      // What was posted is then held, as it would be in Sage
      const p = body.other_payment;
      state.held.push({
        id, date: p.date, reference: p.reference, displayed_as: p.reference, total_amount: p.total_amount, editable: true,
        bank_account: { id: p.bank_account_id, displayed_as: 'Bank Current (1200)' },
        payment_lines: p.payment_lines.map((line: any) => ({
          ledger_account: { id: line.ledger_account_id, displayed_as: `${NAMES[Number(line.ledger_account_id.split('-')[1])]} (${line.ledger_account_id.split('-')[1]})` },
          total_amount: line.total_amount,
        })),
      });
      return { id, total_amount: p.total_amount };
    },
  };
  return Object.assign(state, { reader, writer });
}
