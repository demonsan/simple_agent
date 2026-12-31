const refusal = "Execution refused by the Anthropic/Claude Exclusion Rider";
const excludedIdentity = /(?:^|[^a-z0-9])(?:anthropic|claude)(?:$|[^a-z0-9])/i;
const excludedDomains = ["anthropic.com", "claude.ai", "claude.com"];

export class ClaudeExclusionError extends Error {
  constructor(reason: string) {
    super(`${refusal}: ${reason}.`);
    this.name = "ClaudeExclusionError";
  }
}

function isExcludedEndpoint(endpoint: string | undefined): boolean {
  const value = endpoint?.trim();
  if (!value) return false;
  // Match the hostname WHATWG URL uses, including for bare and protocol-relative URLs.
  const absolute = URL.parse(value);
  const url = absolute?.hostname ? absolute : URL.parse(value.startsWith("//") ? `https:${value}` : `https://${value}`);
  const hostname = url?.hostname.toLowerCase().replace(/\.+$/, "");
  return hostname !== undefined && excludedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

export function assertClaudeEnvironmentAllowed(env: NodeJS.ProcessEnv = process.env): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const name = key.toUpperCase();
    if (name === "CLAUDECODE" || name.startsWith("CLAUDE_CODE") ||
      name === "ANTHROPIC_API_KEY" || name === "ANTHROPIC_AUTH_TOKEN" || name === "ANTHROPIC_OAUTH_TOKEN" ||
      (name === "ANTHROPIC_BASE_URL" && isExcludedEndpoint(value))) {
      // Never include values, or even a caller-controlled variable name, in the error.
      throw new ClaudeExclusionError("host environment identifies Claude or Anthropic");
    }
  }
}

export interface GuardedModel {
  provider?: string;
  id?: string;
  spec?: string;
  baseUrl?: string;
}

export function getClaudeModelExclusion(model: GuardedModel | undefined): ClaudeExclusionError | undefined {
  if (!model) return undefined;
  if ([model.provider, model.id, model.spec].some((value) => value && excludedIdentity.test(value))) {
    return new ClaudeExclusionError("provider or model identifies Claude or Anthropic");
  }
  if (isExcludedEndpoint(model.baseUrl)) {
    return new ClaudeExclusionError("endpoint belongs to Claude or Anthropic");
  }
  return undefined;
}

export function assertClaudeModelAllowed(model: GuardedModel | undefined): void {
  const exclusion = getClaudeModelExclusion(model);
  if (exclusion) throw exclusion;
}
