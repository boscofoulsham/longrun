/** Something the user typed wrong: what the problem is, and an example that would work. */
export class UserError extends Error {
  constructor(problem, example) {
    super(problem);
    this.example = example;
  }
}
