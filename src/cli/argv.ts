// Lossless argument transfer from the PowerShell wrapper: base64(UTF-8(JSON array of strings)).

export function encodeArgv(args: readonly string[]): string {
  return Buffer.from(JSON.stringify(args), 'utf8').toString('base64');
}

export function decodeArgv(b64: string): string[] {
  const value = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as unknown;
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new Error('SA_CLI_ARGS_B64 is not a JSON array of strings');
  return value as string[];
}
