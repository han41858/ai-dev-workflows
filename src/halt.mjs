export class Halt extends Error {
  code;
  // Numbers a limit halt may attach for the run log. Never text.
  limit;
  size;

  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
