export class TallyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
export function refuse(code, message) {
  throw new TallyError(code, message);
}
const EXITS = { "E-USAGE": 2, "E-AMOUNT": 2, "E-QUERY": 2, "E-BOOK": 3, "E-RULE": 3, "E-IMPORT": 4 };
export const exitCode = (code) => EXITS[code] ?? 1;
