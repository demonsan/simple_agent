import {
  CombinedAutocompleteProvider,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions
} from "@earendil-works/pi-tui";
import type { SuperAgentOrchestrator } from "../core/orchestrator.js";
import { buildSlashCommands, type CommandContext } from "./commands.js";
import type { ModelService } from "./model-service.js";

/**
 * Autocomplete provider combining Pi's CombinedAutocompleteProvider (slash commands,
 * dynamic command argument completions, and file paths) with live `@<agent_id>` steering completion.
 */
export class SuperAgentAutocompleteProvider implements AutocompleteProvider {
  readonly triggerCharacters = ["/", "@"];
  private readonly base: CombinedAutocompleteProvider;

  constructor(
    private readonly orchestrator: SuperAgentOrchestrator,
    cwd: string,
    modelService?: ModelService,
    getActiveWindow?: () => string,
    sessions?: CommandContext["sessions"]
  ) {
    this.base = new CombinedAutocompleteProvider(
      buildSlashCommands(orchestrator, modelService, getActiveWindow, sessions),
      cwd
    );
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean }
  ): Promise<AutocompleteSuggestions | null> {
    const line = lines[cursorLine] ?? "";
    const beforeCursor = line.slice(0, cursorCol);

    // Match `@` token at start of line or after whitespace
    const atMatch = beforeCursor.match(/(?:^|\s)(@[a-zA-Z0-9_.-]*)$/);
    if (atMatch) {
      const prefix = atMatch[1];
      const query = prefix.slice(1).toLowerCase();
      const agents = this.orchestrator
        .listAgents("human")
        .filter(
          (a) =>
            a.id.toLowerCase().includes(query) ||
            a.name.toLowerCase().includes(query)
        );
      if (agents.length > 0) {
        return {
          prefix,
          items: agents.map((a) => ({
            value: `@${a.id} `,
            label: `@${a.id}`,
            description: `${a.name} <${a.status}>`
          }))
        };
      }
    }

    return this.base.getSuggestions(lines, cursorLine, cursorCol, options);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    if (prefix.startsWith("@") && item.value.startsWith("@")) {
      const line = lines[cursorLine] ?? "";
      const start = cursorCol - prefix.length;
      const nextLine = line.slice(0, start) + item.value + line.slice(cursorCol);
      const nextLines = [...lines];
      nextLines[cursorLine] = nextLine;
      return {
        lines: nextLines,
        cursorLine,
        cursorCol: start + item.value.length
      };
    }
    return this.base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  }

  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    return this.base.shouldTriggerFileCompletion(lines, cursorLine, cursorCol);
  }
}
