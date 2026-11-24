import type { SuggestedTimeSlot, SuggestedTimes } from "@/services/conversation";

export const PRIVACY_NOTE = "Index reads your calendar on demand and does not store free/busy, events, or these suggestions. Only a time you choose to send is added to the chat, as an ordinary message.";

interface SuggestedTimesCardProps {
  suggestion: SuggestedTimes;
  sharing: boolean;
  onShareSlot: (slot: SuggestedTimeSlot) => void;
  onShareAll: () => void;
  onDismiss: () => void;
}

export default function SuggestedTimesCard({ suggestion, sharing, onShareSlot, onShareAll, onDismiss }: SuggestedTimesCardProps) {
  return (
    <div style={{ border: "1px solid #000", background: "#FBFAF7", padding: "12px 14px", display: "grid", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
        <div style={{ fontFamily: "var(--mac-mono)", fontSize: 11, letterSpacing: 0.8, textTransform: "uppercase", fontWeight: 700, color: "#000" }}>
          suggested times · next 7 days
        </div>
        <button type="button" onClick={onDismiss} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "var(--mac-mono)", fontSize: 11, color: "var(--ink-2)" }}>
          hide
        </button>
      </div>
      <p style={{ margin: 0, fontFamily: "var(--mac-sans)", fontSize: 12, lineHeight: 1.45, color: "var(--ink-2)" }}>
        {PRIVACY_NOTE} Pick a time to send it.
      </p>
      {suggestion.slots.length === 0 ? (
        <p style={{ margin: 0, fontFamily: "var(--mac-mono)", fontSize: 12 }}>no free windows in the next 7 days.</p>
      ) : (
        <div style={{ display: "grid", gap: 6 }}>
          {suggestion.slots.map((slot) => (
            <button
              key={`${slot.start}-${slot.end}`}
              type="button"
              disabled={sharing}
              onClick={() => onShareSlot(slot)}
              style={{
                textAlign: "left",
                fontFamily: "var(--mac-mono)",
                fontSize: 12,
                padding: "7px 10px",
                border: "1px solid #000",
                background: "#fff",
                color: "#000",
                boxShadow: "1px 1px 0 rgba(0,0,0,0.2)",
                cursor: sharing ? "default" : "pointer",
              }}
            >
              {slot.label}
            </button>
          ))}
        </div>
      )}
      {suggestion.slots.length > 0 && (
        <button
          type="button"
          disabled={sharing}
          onClick={onShareAll}
          style={{
            justifySelf: "start",
            fontFamily: "var(--mac-mono)",
            fontSize: 12,
            padding: "5px 12px",
            border: "1px solid #000",
            background: sharing ? "#F2F0EC" : "#fff",
            cursor: sharing ? "default" : "pointer",
          }}
        >
          {sharing ? "sending…" : "share all in chat"}
        </button>
      )}
    </div>
  );
}
