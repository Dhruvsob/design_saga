import { useEffect, useRef, useState } from "react";
import { Microphone, Stop } from "@phosphor-icons/react";
import { dictationErrorMessage, speechRecognitionCtor } from "../lib/dictation";

/**
 * A microphone button that turns one spoken sentence into text, using the
 * browser's own speech recognition (free; no app server or paid service).
 * Browsers without speech recognition get no button at all.
 *
 * onText(text) gets the words heard; onStatus({ listening, error }) reports
 * progress so the form can show it under the field.
 */
export default function VoiceInput({ onText, onStatus, lang = "en-IN", label = "Dictate", testid = "voice-input" }) {
  const [listening, setListening] = useState(false);
  const recognition = useRef(null);
  const Recognizer = speechRecognitionCtor(typeof window === "undefined" ? undefined : window);

  // Stop listening if the form closes mid-sentence.
  useEffect(() => {
    const holder = recognition;
    return () => holder.current?.abort?.();
  }, []);

  if (!Recognizer) return null;

  const report = (state) => onStatus?.(state);

  const start = () => {
    const rec = new Recognizer();
    rec.lang = lang;
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.continuous = false;
    let failed = "";
    rec.onresult = (event) => {
      const text = Array.from(event.results || [])
        .map((result) => result?.[0]?.transcript || "")
        .join(" ")
        .trim();
      if (text) onText(text);
    };
    rec.onerror = (event) => {
      failed = dictationErrorMessage(event?.error);
    };
    rec.onend = () => {
      recognition.current = null;
      setListening(false);
      report({ listening: false, error: failed });
    };
    recognition.current = rec;
    try {
      rec.start();
      setListening(true);
      report({ listening: true, error: "" });
    } catch {
      recognition.current = null;
      report({ listening: false, error: dictationErrorMessage("") });
    }
  };

  const stop = () => recognition.current?.stop?.();

  return (
    <button
      type="button"
      onClick={listening ? stop : start}
      aria-pressed={listening}
      aria-label={listening ? "Stop dictation" : label}
      title={listening ? "Stop dictation"
        : `${label}. Your browser turns speech into text; Chrome and Edge send the audio to their speech service.`}
      className={`btn-icon !w-8 !h-8 ${listening ? "text-[var(--danger)] animate-pulse" : "text-[var(--ink-2)] hover:text-[var(--ink)]"}`}
      data-testid={testid}
    >
      {listening ? <Stop size={15} weight="fill" /> : <Microphone size={16} />}
    </button>
  );
}
