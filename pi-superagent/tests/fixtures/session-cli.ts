import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runCli } from "../../src/cli/index.js";

// Real Pi JSONL and context reconstruction, with a deterministic assistant in
// place of the network model. This executable also re-enters via execve.
void runCli(process.argv.slice(2), {
  async createModelService() {
    return {
      getActiveModel: () => ({ spec: "test/echo", source: "settings" }),
      listAvailableModels: () => [],
      selectModel: async () => ({ ok: false, error: "No model selection in this fixture." }),
      refresh: async () => undefined
    };
  },
  adapterFactory: {
    async create(ctx) {
      const sessionDir = path.join(ctx.sessionsDir, ctx.node.id);
      const session = ctx.node.sessionFile
        ? SessionManager.open(ctx.node.sessionFile, sessionDir)
        : SessionManager.create(ctx.cwd, sessionDir);
      return {
        agentId: ctx.node.id,
        get sessionFile() { return session.getSessionFile(); },
        isStreaming: () => false,
        async prompt(text) {
          const messages = session.buildSessionContext().messages;
          const previous = messages.filter((message) => message.role === "user").length;
          const assistantText = `echo:${text} (previous=${previous})`;
          const timestamp = Date.now();
          session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp });
          session.appendMessage({
            role: "assistant", content: [{ type: "text", text: assistantText }], timestamp,
            api: "openai-completions", provider: "test", model: "echo", stopReason: "stop",
            usage: {
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            }
          });
          ctx.onAssistantMessageEnd?.(ctx.node.id, assistantText);
          return { assistantText };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        dispose() {}
      };
    }
  }
}).catch((error: Error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
