import { useEffect, useState, useRef } from "react";
import { Send, StopCircle, Paperclip, X, Mic, MicOff, Volume2, VolumeX } from "lucide-react";
import { api } from "@/lib/api";
import type { ModelInfo } from "@/lib/api";
import { Markdown } from "@/components/Markdown";
import { DnaLoader } from "@/components/DnaLoader";
import { Button } from "@/components/ui/button";

interface MiniSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly [index: number]: { readonly transcript: string };
}
interface MiniSpeechRecognitionEvent {
  readonly resultIndex: number;
  readonly results: ArrayLike<MiniSpeechRecognitionResult>;
}
interface MiniSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: MiniSpeechRecognitionEvent) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}
type SpeechRecognitionCtor = new () => MiniSpeechRecognition;

interface ChatMsg {
  role: "user" | "assistant" | "system" | "command";
  content: string;
}

export default function ChatPage() {
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [modelInfo, setModelInfo] = useState<ModelInfo | null>(null);
  const [attachedFile, setAttachedFile] = useState<{ name: string; dataUrl: string } | null>(null);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState<boolean>(() => {
    try {
      return localStorage.getItem("hermes:speakReplies") === "1";
    } catch {
      return false;
    }
  });
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const recognitionRef = useRef<MiniSpeechRecognition | null>(null);

  const toggleVoiceInput = (): void => {
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const SR = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!SR) {
      alert("Voice input not supported in this browser.");
      return;
    }
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const r = new SR();
    r.lang = navigator.language || "en-US";
    r.continuous = false;
    r.interimResults = true;
    let finalText = "";
    r.onresult = (e: MiniSpeechRecognitionEvent): void => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const piece = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += piece;
        else interim += piece;
      }
      setInput((finalText + interim).trim());
    };
    r.onerror = (): void => setListening(false);
    r.onend = (): void => setListening(false);
    recognitionRef.current = r;
    setListening(true);
    r.start();
  };

  useEffect(() => {
    api.getModelInfo().then(setModelInfo).catch(() => {});
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleFileAttach = () => {
    const el = document.createElement("input");
    el.type = "file";
    el.accept = "image/*";
    el.onchange = (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        setAttachedFile({ name: file.name, dataUrl: reader.result as string });
      };
      reader.readAsDataURL(file);
    };
    el.click();
  };

  const abortStream = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
  };

  const send = async () => {
    const text = input.trim();
    if (!text && !attachedFile) return;
    if (streaming) return;

    const displayText = text || "(image)";
    setInput("");
    setStreaming(true);

    // Build the message content
    let content = text;
    if (attachedFile && text) {
      content = `${text}\n[Attached image: ${attachedFile.name}]`;
    } else if (attachedFile) {
      content = `[Attached image: ${attachedFile.name}]`;
    }
    setAttachedFile(null);

    // Show user message
    setMessages((prev) => [...prev, { role: "user", content: displayText }]);

    // Slash commands — proxy to command endpoint
    if (text.startsWith("/")) {
      const parts = text.split(/\s+/);
      const cmd = parts[0].slice(1);
      const args = parts.slice(1).join(" ");
      try {
        const r = await api.executeCommand({ command: "/" + cmd, args });
        setMessages((prev) => [
          ...prev,
          { role: "command", content: r.output || "(no output)" },
        ]);
      } catch (e: any) {
        setMessages((prev) => [
          ...prev,
          { role: "system", content: `Error: ${e.message}` },
        ]);
      }
      setStreaming(false);
      return;
    }

    // Build message history for the API
    // Send last N messages for context (plus the new one)
    const history = messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-20)
      .map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: "user", content });

    // Stream response via gateway API
    const controller = new AbortController();
    abortRef.current = controller;
    let assistantContent = "";

    // Create placeholder assistant message
    setMessages((prev) => [...prev, { role: "assistant", content: "" }]);

    try {
      for await (const delta of api.streamChat(history, {
        sessionId: sessionIdRef.current || undefined,
        onSessionId: (id) => { sessionIdRef.current = id; },
      })) {
        if (controller.signal.aborted) break;
        assistantContent += delta;
        setMessages((prev) => {
          const updated = [...prev];
          updated[updated.length - 1] = { role: "assistant", content: assistantContent };
          return updated;
        });
      }
    } catch (e: any) {
      if (!controller.signal.aborted) {
        setMessages((prev) => {
          const updated = [...prev];
          updated[updated.length - 1] = {
            role: "system",
            content: `Error: ${e.message}`,
          };
          return updated;
        });
      }
    }

    abortRef.current = null;
    setStreaming(false);
    inputRef.current?.focus();

    if (speakReplies && assistantContent && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(assistantContent);
        utter.lang = navigator.language || "en-US";
        utter.rate = 1.0;
        window.speechSynthesis.speak(utter);
      } catch {}
    }
  };

  const toggleSpeakReplies = (): void => {
    setSpeakReplies((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("hermes:speakReplies", next ? "1" : "0");
      } catch {}
      if (!next && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      return next;
    });
  };

  const handleKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="flex flex-col h-[calc(100vh-4rem)]">
      {/* Context bar */}
      <div className="flex items-center gap-3 px-4 py-2 border-b border-border text-xs text-muted-foreground shrink-0">
        <span className="font-medium">{modelInfo?.model_short || "—"}</span>
        {modelInfo?.provider && <span className="opacity-60">via {modelInfo.provider}</span>}
        <span className="opacity-40">|</span>
        <span className="text-green-500">● Ready</span>
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {messages.length === 0 && (
          <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
            <p className="text-lg font-display mb-2">Hermes Agent</p>
            <p className="text-sm opacity-60">Send a message to start chatting</p>
          </div>
        )}
        {messages.map((msg, i) => (
          <div key={i} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
            <div
              className={`max-w-[85%] rounded-lg px-3 py-2 ${
                msg.role === "user"
                  ? "bg-primary text-primary-foreground"
                  : msg.role === "system"
                    ? "bg-muted text-muted-foreground italic text-sm"
                    : msg.role === "command"
                      ? "bg-secondary text-secondary-foreground font-mono text-xs whitespace-pre-wrap"
                      : "bg-secondary text-secondary-foreground"
              }`}
            >
              {msg.role === "assistant" ? (
                <div className="prose prose-sm dark:prose-invert max-w-none whitespace-pre-wrap break-words">
                  {streaming && i === messages.length - 1 && !msg.content ? (
                    <DnaLoader />
                  ) : (
                    <>
                      <Markdown content={msg.content} />
                      {streaming && i === messages.length - 1 && (
                        <span className="inline-block w-1.5 h-4 bg-foreground/70 animate-pulse ml-0.5 align-text-bottom" />
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div className="whitespace-pre-wrap break-words">{msg.content}</div>
              )}
            </div>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      {/* Attachment preview */}
      {attachedFile && (
        <div className="flex items-center gap-2 px-4 py-1 border-t border-border text-xs">
          <Paperclip className="h-3 w-3" />
          <span className="truncate">{attachedFile.name}</span>
          <button onClick={() => setAttachedFile(null)} className="text-muted-foreground hover:text-foreground">
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Input bar */}
      <div className="flex items-end gap-2 px-4 py-3 border-t border-border shrink-0">
        <Button variant="ghost" size="icon" className="shrink-0 h-9 w-9" onClick={handleFileAttach}>
          <Paperclip className="h-4 w-4" />
        </Button>
        <Button
          variant={listening ? "destructive" : "ghost"}
          size="icon"
          className="shrink-0 h-9 w-9"
          onClick={toggleVoiceInput}
          disabled={streaming}
          title={listening ? "Stop listening" : "Voice input"}
        >
          {listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
        </Button>
        <Button
          variant={speakReplies ? "default" : "ghost"}
          size="icon"
          className="shrink-0 h-9 w-9"
          onClick={toggleSpeakReplies}
          title={speakReplies ? "Stop speaking replies" : "Speak replies"}
        >
          {speakReplies ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
        </Button>
        <textarea
          ref={inputRef}
          className="flex-1 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring min-h-[38px] max-h-[120px]"
          placeholder="Message Hermes..."
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKey}
          rows={1}
          disabled={streaming}
        />
        {streaming ? (
          <Button variant="destructive" size="icon" className="shrink-0 h-9 w-9" onClick={abortStream}>
            <StopCircle className="h-4 w-4" />
          </Button>
        ) : (
          <Button size="icon" className="shrink-0 h-9 w-9" onClick={send} disabled={!input.trim() && !attachedFile}>
            <Send className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
}
