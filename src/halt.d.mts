export declare class Halt extends Error {
  code: string;
  limit?: number;
  size?: number;
  constructor(code: string, message: string);
}
