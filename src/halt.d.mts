export declare class Halt extends Error {
  code: string;
  limit?: number;
  size?: number;
  budget?: string;
  resultError?: string;
  editDiagnostics?: import('./model/result-error.ts').EditDiagnostics;
  constructor(code: string, message: string);
}
