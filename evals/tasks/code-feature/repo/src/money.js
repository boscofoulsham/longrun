/** 123450 -> "£1,234.50" */
export function pounds(pence) {
  const whole = Math.trunc(pence / 100).toString().replace(/\B(?=(\d{3})+$)/g, ",");
  return `£${whole}.${String(pence % 100).padStart(2, "0")}`;
}
