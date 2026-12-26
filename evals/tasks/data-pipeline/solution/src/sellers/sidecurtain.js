import { roundPence } from "../money.js";
import { clock, inLondon } from "../time.js";

const FEE = 45;
const TYPES = ["order.created", "order.changed", "order.cancelled"];

function moment(at) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):\d{2}(\.\d+)?Z$/.exec(at ?? "");
  return m && clock(...m.slice(1, 6).map(Number)) ? Date.parse(at) : null;
}
const pence = (price) => (/^\d+(\.\d{1,2})?$/.test(price ?? "") ? Math.round(Number(price) * 100) : null);
const whole = (n) => Number.isInteger(n) && n > 0;

export const sidecurtain = {
  name: "sidecurtain",
  pattern: /^sidecurtain-.*\.jsonl$/,
  read(files, shows) {
    const rejects = [];
    const events = new Map();
    for (const { name, text } of files) {
      text.split("\n").forEach((line, i) => {
        if (line.trim() === "") return;
        const where = { file: name, line: i + 1 };
        try {
          const event = JSON.parse(line);
          if (event === null || typeof event !== "object") throw new Error("not an event");
          if (TYPES.includes(event.type) && !events.has(event.event)) events.set(event.event, { ...event, where, ms: moment(event.at) });
        } catch {
          rejects.push({ ...where, reason: "bad-record" });
        }
      });
    }
    const orders = new Map();
    const ofType = (type) => [...events.values()].filter((e) => e.type === type);
    const reject = (e, reason) => rejects.push({ ...e.where, reason });
    // Creations first, whatever their time says: a clock that is off must not turn an order into an unknown one.
    for (const e of ofType("order.created")) {
      const show = shows.find(e.show);
      const price = pence(e.price);
      const discount = e.discount ?? 0;
      let reason = null;
      if (show === null) reason = "unknown-show";
      else if (e.ms === null) reason = "bad-date";
      else if (!whole(e.tickets)) reason = "bad-quantity";
      else if (price === null || !(discount >= 0 && discount <= 100)) reason = "bad-amount";
      if (reason) reject(e, reason);
      orders.set(e.order, reason ? null : { show, price, discount, tickets: e.tickets, sold: e.ms, cancelled: null });
    }
    const later = [...ofType("order.changed"), ...ofType("order.cancelled")].sort((a, b) => a.ms - b.ms);
    for (const e of later) {
      const order = orders.get(e.order);
      if (order === undefined) reject(e, "unknown-order");
      if (!order || order.cancelled !== null) continue;
      if (e.ms === null) reject(e, "bad-date");
      else if (e.type === "order.cancelled") order.cancelled = e.ms;
      else if (whole(e.tickets)) order.tickets = e.tickets;
      else reject(e, "bad-quantity");
    }
    const sales = [];
    for (const [ref, order] of orders) {
      if (!order) continue;
      const paid = roundPence(order.price * order.tickets * (100 - order.discount), 100);
      sales.push({ ref, kind: "sale", sold_at: inLondon(order.sold), show: order.show, tickets: order.tickets, net_pence: paid - FEE * order.tickets });
      if (order.cancelled !== null) {
        sales.push({ ref, kind: "refund", sold_at: inLondon(order.cancelled), show: order.show, tickets: -order.tickets, net_pence: -paid });
      }
    }
    return { sales, rejects };
  }
};
