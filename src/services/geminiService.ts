import { AppConfig } from "../types";
import { executeAssistantTool, ToolExecutionResult } from "./toolService";

export function resetZoyaSession() {
  // Chat history is passed per-request from client state to /api/chat.
}

export async function getZoyaResponse(
  prompt: string,
  history: { sender: "user" | "zoya"; text: string }[] = [],
  config: AppConfig,
  onToolExecuted?: (result: ToolExecutionResult) => void
): Promise<string> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      history,
      config: {
        userName: config.userName,
        assistantName: config.assistantName,
        systemPrompt: config.systemPrompt,
        voiceName: config.voiceName,
        activeTopicOrScript: config.activeTopicOrScript,
      },
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error || `Server error (${response.status})`);
  }

  if (Array.isArray(data?.toolActions)) {
    for (const action of data.toolActions) {
      if (action?.name) {
        const result = executeAssistantTool(action.name, action.args || {});
        onToolExecuted?.(result);
      }
    }
  }

  return data?.text || "Haan ji, main yahin hoon aapke sath.";
}

export async function getZoyaAudio(text: string, config: AppConfig): Promise<string | null> {
  const response = await fetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      voiceName: config.voiceName,
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error || `TTS server error (${response.status})`);
  }

  return data?.audioBase64 || null;
}
