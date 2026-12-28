export declare class Halt extends Error {
  code: string;
  limit?: number;
  size?: number;
  budget?: string;
  resultError?: string;
  constructor(code: string, message: string);
}
