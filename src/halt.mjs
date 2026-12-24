export class Halt extends Error {
  code;
  // Numbers a limit halt may attach for the run log. Never text.
  limit;
  size;
  // Counts and unverified paths of accepted in_progress submissions. Verify paths before display.
  progress;

  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
