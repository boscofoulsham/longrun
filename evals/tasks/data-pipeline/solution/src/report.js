import { monday } from "./time.js";

const empty = () => ({ tickets: 0, boxoffice_pence: 0, nest_pence: 0, sidecurtain_pence: 0, total_pence: 0 });
function add(row, sale) {
  row.tickets += sale.tickets;
  row[`${sale.seller}_pence`] += sale.net_pence;
  row.total_pence += sale.net_pence;
}

export function report(sales, shows) {
  const weeks = new Map();
  for (const sale of sales) {
    const week = monday(sale.sold_at.slice(0, 10));
    if (!weeks.has(week)) weeks.set(week, new Map());
    const rows = weeks.get(week);
    if (!rows.has(sale.show)) rows.set(sale.show, { week, show: sale.show, title: shows.title(sale.show), ...empty() });
    add(rows.get(sale.show), sale);
  }
  return [...weeks.keys()].sort().flatMap((week) => {
    const rows = [...weeks.get(week).values()].sort((a, b) => b.total_pence - a.total_pence || (a.show < b.show ? -1 : 1));
    const total = { week, show: "TOTAL", title: "", ...empty() };
    for (const row of rows) for (const key of Object.keys(empty())) total[key] += row[key];
    return [...rows, total];
  });
}
