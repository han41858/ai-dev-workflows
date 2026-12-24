export declare class Halt extends Error {
  code: string;
  limit?: number;
  size?: number;
  budget?: string;
  constructor(code: string, message: string);
}
