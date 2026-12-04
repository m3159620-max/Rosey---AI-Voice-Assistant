import { AppConfig, AppState } from "../types";
import { executeAssistantTool, ToolExecutionResult } from "./toolService";
import {
  ensureAudioContextRunning,
  decodePcm16Chunk,
  getOutputAudioContext,
} from "../utils/audioUtils";

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const len = bytes.byteLength;
  const chunkSize = 2048;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    binary += String.fromCharCode.apply(null, chunk as any);
  }
  return btoa(binary);
}

function downsampleTo16k(inputData: Float32Array, inputSampleRate: number): Int16Array {
  if (inputSampleRate === 16000) {
    const pcm16 = new Int16Array(inputData.length);
    for (let i = 0; i < inputData.length; i++) {
      const s = Math.max(-1, Math.min(1, inputData[i]));
      pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return pcm16;
  }

  const ratio = inputSampleRate / 16000;
  const newLength = Math.round(inputData.length / ratio);
  const result = new Int16Array(newLength);
  let offsetResult = 0;
  let offsetInput = 0;

  while (offsetResult < result.length) {
    const nextOffsetInput = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetInput; i < nextOffsetInput && i < inputData.length; i++) {
      accum += inputData[i];
      count++;
    }
    const sample = count > 0 ? accum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    result[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7FFF;
    offsetResult++;
    offsetInput = nextOffsetInput;
  }
  return result;
}

export interface AudioStats {
  contextState: string;
  sampleRate: number;
  chunksReceived: number;
  isPlaying: boolean;
  totalAudioSecondsScheduled: number;
  lastPeakAmplitude: number;
  lastServerMessage?: string;
}

export class LiveSessionManager {
  private ws: WebSocket | null = null;
  private isConnecting: boolean = false;
  private isSessionReady: boolean = false;
  private isExplicitlyStopped: boolean = false;
  private isReconnectingVoice: boolean = false;
  private processingSafetyTimer: any = null;

  // Voice Activity & Audio streaming state
  private lastUserTranscript: string = "";
  public totalChunksReceived: number = 0;
  public totalAudioSecondsScheduled: number = 0;
  public lastPeakAmplitude: number = 0;
  private lastServerMessageType: string = "none";

  // Audio Capture & Playback share ONE AudioContext to prevent device lockouts
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private micMuteGain: GainNode | null = null;

  // Audio Playback state (Gapless 24kHz PCM scheduling through GainNode)
  private playbackGain: GainNode | null = null;
  private activeSources: Set<AudioBufferSourceNode> = new Set();
  private nextStartTime: number = 0;
  private isPlaying: boolean = false;

  // Debouncing actions
  private lastExecutedActionTime: number = 0;
  private lastExecutedActionSignature: string = "";

  private wakeLock: any = null;

  public isMuted: boolean = false;
  public isMicMuted: boolean = false;
  public volume: number = 1.0;

  public setMicMuted(muted: boolean) {
    this.isMicMuted = muted;
    if (this.mediaStream) {
      this.mediaStream.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
    }
    if (muted) {
      this.onAudioLevel(0);
    }
  }

  public onStateChange: (state: AppState) => void = () => {};
  public onMessage: (sender: "user" | "zoya", text: string) => void = () => {};
  public onAudioLevel: (level: number) => void = () => {};
  public onOutputAudioLevel: (level: number) => void = () => {};
  public onToolExecuted: (result: ToolExecutionResult) => void = () => {};
  public onError: (error: { type: "mic" | "playback" | "connection"; message: string; code?: number; reason?: string }) => void = () => {};
  public onAudioStats: (stats: AudioStats) => void = () => {};

  private boundVisibilityHandler: () => void;

  constructor(private config: AppConfig) {
    this.boundVisibilityHandler = this.handleVisibilityChange.bind(this);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.boundVisibilityHandler);
    }
  }

  private handleVisibilityChange() {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      if (this.audioContext && this.audioContext.state === "suspended") {
        this.audioContext.resume().then(() => this.broadcastAudioStats()).catch(() => {});
      }
    }
  }

  private broadcastAudioStats() {
    if (this.audioContext) {
      this.onAudioStats({
        contextState: this.audioContext.state,
        sampleRate: this.audioContext.sampleRate,
        chunksReceived: this.totalChunksReceived,
        isPlaying: this.isPlaying,
        totalAudioSecondsScheduled: this.totalAudioSecondsScheduled,
        lastPeakAmplitude: this.lastPeakAmplitude,
        lastServerMessage: this.lastServerMessageType,
      });
    }
  }

  private async requestWakeLock() {
    if (typeof navigator !== "undefined" && "wakeLock" in navigator) {
      try {
        this.wakeLock = await (navigator as any).wakeLock.request("screen");
      } catch {}
    }
  }

  private releaseWakeLock() {
    if (this.wakeLock) {
      try {
        this.wakeLock.release().catch(() => {});
      } catch {}
      this.wakeLock = null;
    }
  }

  async start() {
    this.isExplicitlyStopped = false;
    this.setMicMuted(false);
    this.onStateChange("processing");
    this.totalChunksReceived = 0;
    this.totalAudioSecondsScheduled = 0;
    this.lastPeakAmplitude = 0;

    try {
      // 1. Create and resume the output AudioContext on the user's click
      this.audioContext = await ensureAudioContextRunning();
      if (this.audioContext.state !== "running") {
        await this.audioContext.resume();
      }
      console.log(
        `[Live AudioContext] Active state: "${this.audioContext.state}", sampleRate: ${this.audioContext.sampleRate}Hz`
      );

      // 2. Setup GainNode (gain = 1.0) connected to audioContext.destination
      if (!this.playbackGain) {
        this.playbackGain = this.audioContext.createGain();
        this.playbackGain.connect(this.audioContext.destination);
      }
      this.playbackGain.gain.value = 1.0;
      this.nextStartTime = this.audioContext.currentTime;
      this.broadcastAudioStats();

      this.audioContext.onstatechange = () => {
        console.log(`[AudioContext onstatechange]: ${this.audioContext?.state}`);
        this.broadcastAudioStats();
      };

      // 3. Acquire Microphone with full echo cancellation
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        !navigator.mediaDevices.getUserMedia
      ) {
        this.stop();
        this.onError({
          type: "mic",
          message:
            "Microphone access is unavailable in this browser or requires a secure (HTTPS) connection.",
          reason: "Unavailable",
        });
        return;
      }

      try {
        if (!this.mediaStream) {
          try {
            this.mediaStream = await navigator.mediaDevices.getUserMedia({
              audio: {
                channelCount: 1,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              },
            });
          } catch (constraintErr: any) {
            if (
              constraintErr?.name === "OverconstrainedError" ||
              constraintErr?.name === "ConstraintNotSatisfiedError"
            ) {
              this.mediaStream = await navigator.mediaDevices.getUserMedia({
                audio: true,
              });
            } else {
              throw constraintErr;
            }
          }
        }
      } catch (micErr: any) {
        const errName = micErr?.name || "";
        const isPermissionErr =
          errName === "NotAllowedError" ||
          errName === "PermissionDeniedError" ||
          (micErr?.message || "").toLowerCase().includes("permission denied");

        if (isPermissionErr) {
          console.warn("Microphone permission denied:", micErr?.message || errName);
        } else {
          console.error("Microphone access failed:", micErr);
        }

        let errorMsg = "Could not access microphone.";
        if (isPermissionErr) {
          errorMsg =
            "Microphone permission denied. Please allow microphone access in browser settings.";
        } else if (errName === "NotFoundError" || errName === "DevicesNotFoundError") {
          errorMsg = "No microphone found on your device.";
        } else if (errName === "NotReadableError" || errName === "TrackStartError") {
          errorMsg = "Microphone is in use by another app.";
        }

        this.stop();
        this.onError({ type: "mic", message: errorMsg, reason: errName || "MicError" });
        return;
      }

      // 4. Capture mic on the SAME AudioContext
      if (!this.source && this.mediaStream && this.audioContext) {
        this.source = this.audioContext.createMediaStreamSource(this.mediaStream);
        this.processor = this.audioContext.createScriptProcessor(2048, 1, 1);

        this.processor.onaudioprocess = (e) => {
          if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSessionReady || this.isConnecting) {
            return;
          }

          const inputData = e.inputBuffer.getChannelData(0);

          let sumSquares = 0;
          for (let i = 0; i < inputData.length; i++) {
            sumSquares += inputData[i] * inputData[i];
          }
          const rms = Math.sqrt(sumSquares / inputData.length);
          this.onAudioLevel(rms);

          const pcm16 = downsampleTo16k(inputData, this.audioContext?.sampleRate || 48000);
          const uint8 = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
          const base64Data = uint8ToBase64(uint8);

          try {
            this.ws.send(JSON.stringify({ type: "audio", data: base64Data }));
          } catch (err) {
            console.warn("Audio stream send warning:", err);
          }
        };

        this.source.connect(this.processor);
        this.micMuteGain = this.audioContext.createGain();
        this.micMuteGain.gain.value = 0;
        this.processor.connect(this.micMuteGain);
        this.micMuteGain.connect(this.audioContext.destination);
      }

      await this.requestWakeLock();
      this.connectLiveSession();
    } catch (error: any) {
      console.error("Failed to start Live Session:", error);
      this.stop();
      if (!error.message?.includes("Microphone")) {
        this.onError({
          type: "connection",
          message: error.message || "Failed to start live session.",
        });
      }
    }
  }

  private connectLiveSession() {
    if (this.isConnecting || this.isExplicitlyStopped) return;
    this.isConnecting = true;
    this.isSessionReady = false;

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/api/live`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.isExplicitlyStopped) {
        ws.close();
        return;
      }
      ws.send(
        JSON.stringify({
          type: "start",
          config: {
            userName: this.config.userName,
            assistantName: this.config.assistantName,
            systemPrompt: this.config.systemPrompt,
            voiceName: this.config.voiceName,
            activeTopicOrScript: this.config.activeTopicOrScript,
          },
        })
      );
    };

    ws.onmessage = (event) => {
      let msg: any;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === "open") {
        console.log("[Live Proxy: open] Connected successfully with voice:", msg.voice);
        this.isConnecting = false;
        this.isSessionReady = true;
        this.onStateChange("listening");
        return;
      }

      if (msg.type === "setupComplete") {
        this.lastServerMessageType = "setupComplete";
        this.broadcastAudioStats();
        return;
      }

      if (msg.type === "goAway") {
        this.lastServerMessageType = "goAway";
        console.error("[Live API Message: goAway Received]:", msg.goAway);
        this.onError({
          type: "connection",
          message: `Server sent GoAway: ${JSON.stringify(msg.goAway)}`,
        });
        this.broadcastAudioStats();
        return;
      }

      if (msg.type === "toolCall" && Array.isArray(msg.functionCalls)) {
        this.lastServerMessageType = "toolCall";
        for (const call of msg.functionCalls) {
          const { id, name, args } = call;
          const result = executeAssistantTool(name, args || {});
          this.onToolExecuted(result);

          this.lastExecutedActionSignature = `${name}:${result.url}`;
          this.lastExecutedActionTime = Date.now();

          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send(
                JSON.stringify({
                  type: "toolResponse",
                  functionResponses: [
                    {
                      id,
                      name,
                      response: {
                        output: result.message,
                        url: result.url,
                        status: "Tab opened in browser for user",
                        instruction:
                          "Now reply to the user with a short cheeky, playful comment in 1 short sentence!",
                      },
                    },
                  ],
                })
              );
            } catch (toolRespErr) {
              console.error("[Live API sendToolResponse ERROR]:", toolRespErr);
            }
          }
        }
        this.broadcastAudioStats();
        return;
      }

      if (msg.type === "audio" && typeof msg.data === "string") {
        this.lastServerMessageType = "serverContent";
        this.playAudioChunk(msg.data);
        return;
      }

      if (msg.type === "interrupted") {
        this.lastServerMessageType = "serverContent";
        this.stopPlayback();
        this.onStateChange("listening");
        this.broadcastAudioStats();
        return;
      }

      if (msg.type === "turnComplete") {
        this.lastServerMessageType = "serverContent";
        if (this.processingSafetyTimer) {
          clearTimeout(this.processingSafetyTimer);
          this.processingSafetyTimer = null;
        }
        if (!this.isPlaying) {
          this.onStateChange("listening");
        }
        this.broadcastAudioStats();
        return;
      }

      if (msg.type === "outputText" && typeof msg.text === "string" && msg.text.trim()) {
        this.onMessage("zoya", msg.text.trim());
        return;
      }

      if (msg.type === "inputText" && typeof msg.text === "string") {
        const trimmed = msg.text.trim();
        if (trimmed && trimmed !== this.lastUserTranscript) {
          this.lastUserTranscript = trimmed;
          this.onMessage("user", trimmed);
          this.detectAndTriggerAction(trimmed);
        }
        return;
      }

      if (msg.type === "close") {
        if (this.isReconnectingVoice) return;
        const code = msg.code ?? 1000;
        const rawReason = msg.reason || "";
        let explanation = rawReason;
        if (!explanation) {
          if (code === 1000) explanation = "Normal closure";
          else if (code === 1006)
            explanation = "Abnormal closure (Connection lost or rejected by server)";
          else if (code === 1008) explanation = "Policy violation or invalid setup parameters";
          else if (code === 1002) explanation = "Protocol error";
          else explanation = `Connection closed (Code ${code})`;
        }

        this.ws = null;
        this.isSessionReady = false;
        this.isConnecting = false;
        this.onStateChange("idle");

        if (!this.isExplicitlyStopped) {
          this.onError({
            type: "connection",
            message: `Live voice disconnected (Code ${code}: ${explanation})`,
            code,
            reason: explanation,
          });
        }
        this.broadcastAudioStats();
        return;
      }

      if (msg.type === "error") {
        this.ws = null;
        this.isSessionReady = false;
        this.isConnecting = false;
        this.onStateChange("idle");

        if (!this.isExplicitlyStopped) {
          this.onError({
            type: "connection",
            message: msg.message || "Live voice connection error",
          });
        }
        this.broadcastAudioStats();
      }
    };

    ws.onerror = () => {
      if (this.isReconnectingVoice) return;
      this.isConnecting = false;
      this.isSessionReady = false;
      if (!this.isExplicitlyStopped) {
        this.onError({
          type: "connection",
          message: "Live voice connection error: WebSocket network error occurred",
        });
      }
      this.onStateChange("idle");
      this.broadcastAudioStats();
    };

    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      if (this.isReconnectingVoice) return;

      const code = event?.code ?? 1000;
      const rawReason = event?.reason || "";
      let explanation = rawReason;
      if (!explanation) {
        if (code === 1000) explanation = "Normal closure";
        else if (code === 1006)
          explanation = "Abnormal closure (Connection lost or rejected by server)";
        else explanation = `Connection closed (Code ${code})`;
      }

      this.ws = null;
      this.isSessionReady = false;
      this.isConnecting = false;
      this.onStateChange("idle");

      if (!this.isExplicitlyStopped) {
        this.onError({
          type: "connection",
          message: `Live voice disconnected (Code ${code}: ${explanation})`,
          code,
          reason: explanation,
        });
      }
      this.broadcastAudioStats();
    };
  }

  private detectAndTriggerAction(text: string) {
    const now = Date.now();
    if (now - this.lastExecutedActionTime < 3000) return;

    const lower = text.toLowerCase().trim();

    const ytMatch =
      lower.match(/(?:play|search|suno|dekho)\s+(.+?)\s+on\s+youtube/i) ||
      lower.match(/youtube\s+(?:pe|par)\s+(.+?)\s+(?:chalao|play|search)/i);
    if (ytMatch) {
      const q = ytMatch[1].trim();
      const sig = `youtube_search:${q}`;
      if (this.lastExecutedActionSignature !== sig) {
        this.lastExecutedActionSignature = sig;
        this.lastExecutedActionTime = now;
        const result = executeAssistantTool("youtube_search", { query: q });
        this.onToolExecuted(result);
        return;
      }
    }

    const googleMatch =
      lower.match(/^google\s+(.+)$/i) ||
      lower.match(/(?:search|khojo)\s+(.+?)\s+(?:on|in)\s+google/i) ||
      lower.match(/google\s+(?:pe|par)\s+(.+?)\s+search/i);
    if (googleMatch) {
      const q = googleMatch[1].trim();
      const sig = `google_search:${q}`;
      if (this.lastExecutedActionSignature !== sig) {
        this.lastExecutedActionSignature = sig;
        this.lastExecutedActionTime = now;
        const result = executeAssistantTool("google_search", { query: q });
        this.onToolExecuted(result);
        return;
      }
    }

    const webMatch = lower.match(/^open\s+([a-zA-Z0-9_\-\.]+)/i);
    if (webMatch && !lower.includes("youtube") && !lower.includes("google") && !lower.includes("spotify")) {
      const site = webMatch[1].trim();
      const sig = `open_website:${site}`;
      if (this.lastExecutedActionSignature !== sig) {
        this.lastExecutedActionSignature = sig;
        this.lastExecutedActionTime = now;
        const result = executeAssistantTool("open_website", { url: site });
        this.onToolExecuted(result);
      }
    }
  }

  private playAudioChunk(base64Data: string) {
    if (!base64Data) return;

    try {
      if (!this.audioContext || this.audioContext.state === "closed") {
        this.audioContext = getOutputAudioContext();
      }

      if (!this.audioContext) {
        throw new Error("AudioContext is not initialized.");
      }

      if (this.audioContext.state === "suspended") {
        this.audioContext.resume().catch((err) => {
          console.warn("[AudioContext] Resume on audio chunk failed:", err);
        });
      }

      this.totalChunksReceived++;

      const { float32, sampleCount, peakAmplitude } = decodePcm16Chunk(base64Data);
      if (sampleCount === 0) return;

      this.lastPeakAmplitude = peakAmplitude;
      this.onOutputAudioLevel(peakAmplitude);

      const buffer = this.audioContext.createBuffer(1, sampleCount, 24000);
      buffer.getChannelData(0).set(float32);

      const source = this.audioContext.createBufferSource();
      source.buffer = buffer;

      if (!this.playbackGain) {
        this.playbackGain = this.audioContext.createGain();
        this.playbackGain.connect(this.audioContext.destination);
      }
      this.playbackGain.gain.value = 1.0;
      source.connect(this.playbackGain);

      this.nextStartTime = Math.max(this.audioContext.currentTime, this.nextStartTime);
      source.start(this.nextStartTime);
      this.nextStartTime += buffer.duration;
      this.totalAudioSecondsScheduled += buffer.duration;
      this.isPlaying = true;

      this.onStateChange("speaking");
      this.broadcastAudioStats();

      this.activeSources.add(source);

      source.onended = () => {
        this.activeSources.delete(source);
        if (this.activeSources.size === 0) {
          setTimeout(() => {
            if (this.activeSources.size === 0) {
              this.isPlaying = false;
              this.onStateChange("listening");
              this.broadcastAudioStats();
            }
          }, 80);
        }
      };
    } catch (e: any) {
      console.error("[Audio Playback Chunk ERROR]:", e);
      this.onError({
        type: "playback",
        message: `Audio playback chunk #${this.totalChunksReceived} error: ${e.message || String(e)}`,
      });
    }
  }

  public stopPlayback() {
    for (const source of this.activeSources) {
      try {
        source.stop();
        source.disconnect();
      } catch {}
    }
    this.activeSources.clear();

    if (this.audioContext) {
      this.nextStartTime = this.audioContext.currentTime;
    }
    this.isPlaying = false;
    this.broadcastAudioStats();
  }

  stop() {
    this.isExplicitlyStopped = true;
    this.isSessionReady = false;
    this.isConnecting = false;
    this.setMicMuted(false);
    if (this.processingSafetyTimer) {
      clearTimeout(this.processingSafetyTimer);
      this.processingSafetyTimer = null;
    }

    if (this.processor) {
      this.processor.disconnect();
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.micMuteGain) {
      this.micMuteGain.disconnect();
      this.micMuteGain = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
    }

    this.stopPlayback();

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "stop" }));
        }
        socket.close();
      } catch {}
    }

    this.releaseWakeLock();

    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.boundVisibilityHandler);
    }

    this.onStateChange("idle");
    this.broadcastAudioStats();
  }

  updateConfig(newConfig: AppConfig) {
    const rawVoice = (newConfig.voiceName || "").trim();
    const validFemaleVoices = ["Kore", "Aoede"];
    const sanitizedVoice = validFemaleVoices.includes(rawVoice) ? rawVoice : "Kore";
    newConfig.voiceName = sanitizedVoice;

    const voiceChanged = this.config.voiceName !== sanitizedVoice;
    this.config = newConfig;

    if (voiceChanged && this.ws && !this.isExplicitlyStopped) {
      this.isReconnectingVoice = true;
      const oldWs = this.ws;
      this.ws = null;
      this.isSessionReady = false;
      this.isConnecting = false;
      try {
        if (oldWs.readyState === WebSocket.OPEN) {
          oldWs.send(JSON.stringify({ type: "stop" }));
        }
        oldWs.close();
      } catch {}
      this.isReconnectingVoice = false;
      this.connectLiveSession();
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN && newConfig.activeTopicOrScript?.trim()) {
      try {
        this.ws.send(
          JSON.stringify({
            type: "text",
            text: `[SYSTEM: Active topic or focus updated to: "${newConfig.activeTopicOrScript.trim()}". Weave naturally into conversation in your own sweet, casual speaking style.]`,
          })
        );
      } catch (e) {
        console.warn("Could not notify active session of topic update:", e);
      }
    }
  }

  sendText(text: string) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: "text", text }));
      } catch (err) {
        console.warn("Failed to send text input:", err);
      }
    }
  }
}
