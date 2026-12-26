import { UserError } from "./errors.js";

export function fullName(member) {
  return `${member.first} ${member.last}`;
}

const names = new Intl.Collator("en-GB", { sensitivity: "base" });

/** The order in which we always list people. */
export function byName(a, b) {
  return names.compare(a.last, b.last) || names.compare(a.first, b.first) || (a.id < b.id ? -1 : 1);
}

export function findMember(members, id) {
  const wanted = id.toUpperCase();
  const member = members.find((m) => m.id === wanted);
  if (!member) throw new UserError(`no member ${wanted}`, "kiln members");
  return member;
}

/** The plan on a London day. Plans are not stored in any order. */
export function planOn(member, day) {
  const started = member.plans.filter((p) => p.from <= day).sort((a, b) => (a.from < b.from ? 1 : -1));
  return started[0]?.plan ?? "payg";
}
