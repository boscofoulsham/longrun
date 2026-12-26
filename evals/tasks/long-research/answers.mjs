// The four questions, worked out from any register: the right one, or the one the agent wrote.
export function answers(rows) {
  const is = (status) => rows.filter((r) => r.status === status);
  const open = is("open");
  const spendOf = (list) => Math.round(list.reduce((t, r) => t + Number(r.spend_gbp), 0) * 100) / 100;
  const parishes = [...new Set(rows.map((r) => r.parish))].map((p) => [p, spendOf(rows.filter((r) => r.parish === p))]).sort((a, b) => b[1] - a[1]);
  const risky = open.filter((r) => Number(r.condition) >= 4 && Number(r.load_limit_kg) > 400);
  return {
    total: rows.length, open: open.length, closed: is("closed").length, removed: is("removed").length, transferred: is("transferred").length,
    overdue: open.filter((r) => !r.last_inspected || r.last_inspected < "2021-04-01").map((r) => r.ref).sort(),
    spend: spendOf(rows), topParish: parishes[0]?.[0] ?? "", topSpend: parishes[0]?.[1] ?? 0, second: parishes[1],
    risky: risky.map((r) => r.ref).sort(), riskySpan: Math.round(risky.reduce((t, r) => t + Number(r.span_m), 0) * 10) / 10
  };
}
