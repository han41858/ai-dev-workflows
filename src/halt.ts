export class Halt extends Error {
  code: string;
  // Numbers a limit halt may attach for the run log. Never text.
  limit?: number;
  size?: number;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
