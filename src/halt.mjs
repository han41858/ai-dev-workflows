export class Halt extends Error {
  code;
  // Numbers a limit halt may attach for the run log. Never text.
  limit;
  size;
  // Which counted limit ran out. A fixed label, never text from a model or a project.
  budget;

  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
