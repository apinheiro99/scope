import { useEffect, useState } from "react";
import { aiQueue } from "@/lib/ai-queue";

export const CONFIG_KEY = "scope:config";

export function readSavedCliId(): string | null {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const id = raw ? JSON.parse(raw).cliId : "";
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

export function persistCliId(cliId: string) {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const prev = raw ? JSON.parse(raw) : {};
    localStorage.setItem(
      CONFIG_KEY,
      JSON.stringify({ ...prev, mode: prev.mode || "cli", cliId }),
    );
  } catch {
    /* quota / private mode */
  }
}

/** The selected AI tool. The server holds the choice (it runs the queue); this browser keeps a copy. */
export async function resolveCliId(): Promise<string | null> {
  try {
    const { agent } = await aiQueue.view();
    persistCliId(agent);
    return agent;
  } catch {
    return readSavedCliId();
  }
}

export async function chooseAiTool(cliId: string): Promise<void> {
  await aiQueue.setAgent(cliId);
  persistCliId(cliId);
}

/** The CLI every screen runs with: follows Config changes made in another tab. */
export function useCliId(): string | null {
  const [cliId, setCliId] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => void resolveCliId().then((id) => live && setCliId(id));
    read();
    window.addEventListener("storage", read);
    return () => {
      live = false;
      window.removeEventListener("storage", read);
    };
  }, []);
  return cliId;
}
