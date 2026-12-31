import { TUNNEL_AGENT } from "./ai-queue.ts";

const NAMES: Record<string, string> = { [TUNNEL_AGENT]: "ChatGPT (tunnel)", claude: "Claude Code", codex: "Codex", copilot: "Copilot CLI" };

export const agentName = (id: string): string => NAMES[id] ?? id;
