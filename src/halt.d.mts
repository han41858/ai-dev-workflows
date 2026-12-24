export declare class Halt extends Error {
  code: string;
  limit?: number;
  size?: number;
  progress?: { submissions: number; edits: number; paths: string[] };
  constructor(code: string, message: string);
}
