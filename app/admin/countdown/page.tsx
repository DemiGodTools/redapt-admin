"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";

interface CountdownState {
  enabled: boolean;
  label: string;
  targetAt: string | null;
  infoText: string;
  updatedAt?: string;
}

function formatPreviewRemaining(targetIso: string | null): string {
  if (!targetIso) return "00d : 00h : 00m";
  const diff = Math.max(0, new Date(targetIso).getTime() - Date.now());
  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");

  if (days > 0) {
    return `${pad(days)}d : ${pad(hours)}h : ${pad(mins)}m : ${pad(secs)}s`;
  }
  return `${pad(hours)}h : ${pad(mins)}m : ${pad(secs)}s`;
}

export default function AdminCountdownPage() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [current, setCurrent] = useState<CountdownState | null>(null);
  const [label, setLabel] = useState("Launching in");
  const [infoText, setInfoText] = useState("");
  const [mode, setMode] = useState<"duration" | "datetime">("duration");

  const [days, setDays] = useState("2");
  const [hours, setHours] = useState("14");
  const [minutes, setMinutes] = useState("30");
  const [dateTimeLocal, setDateTimeLocal] = useState("");

  const [nowTick, setNowTick] = useState(Date.now());

  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/admin/countdown");
        const data = await res.json();
        if (data?.success && data?.countdown) {
          const cd = data.countdown as CountdownState;
          setCurrent(cd);
          if (cd.label) setLabel(cd.label);
          if (cd.infoText) setInfoText(cd.infoText);
          if (cd.targetAt) {
            const d = new Date(cd.targetAt);
            if (!Number.isNaN(d.getTime())) {
              const localIso = new Date(d.getTime() - d.getTimezoneOffset() * 60000)
                .toISOString()
                .slice(0, 16);
              setDateTimeLocal(localIso);
            }
          }
        }
      } catch {
        setStatusMsg({ type: "err", text: "Failed to load current countdown." });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const previewTargetIso = useMemo(() => {
    if (mode === "duration") {
      const totalMin =
        (parseInt(days || "0", 10) || 0) * 1440 +
        (parseInt(hours || "0", 10) || 0) * 60 +
        (parseInt(minutes || "0", 10) || 0);
      if (totalMin <= 0) return null;
      return new Date(nowTick + totalMin * 60000).toISOString();
    }
    if (!dateTimeLocal) return null;
    const d = new Date(dateTimeLocal);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }, [mode, days, hours, minutes, dateTimeLocal, nowTick]);

  const handlePublish = async () => {
    setStatusMsg(null);
    setSaving(true);
    try {
      const payload: any = {
        enabled: true,
        label: label.trim() || "Launching in",
        infoText: infoText.trim(),
      };

      if (mode === "duration") {
        const totalMin =
          (parseInt(days || "0", 10) || 0) * 1440 +
          (parseInt(hours || "0", 10) || 0) * 60 +
          (parseInt(minutes || "0", 10) || 0);
        if (totalMin <= 0) {
          setStatusMsg({ type: "err", text: "Please enter a duration greater than 0." });
          setSaving(false);
          return;
        }
        payload.durationMinutes = totalMin;
      } else {
        if (!dateTimeLocal) {
          setStatusMsg({ type: "err", text: "Please select a target date & time." });
          setSaving(false);
          return;
        }
        payload.targetAt = new Date(dateTimeLocal).toISOString();
      }

      const res = await fetch("/api/admin/countdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        setStatusMsg({ type: "err", text: data?.message || "Failed to publish countdown." });
        return;
      }

      setCurrent(data.countdown);
      setStatusMsg({
        type: "ok",
        text: data.firebasePublished
          ? "Countdown published live to Firebase Remote Config & MongoDB backup!"
          : `Saved to MongoDB backup (Firebase publish warning: ${data.firebaseError || "check credentials"}).`,
      });
    } catch {
      setStatusMsg({ type: "err", text: "Network error while publishing countdown." });
    } finally {
      setSaving(false);
    }
  };

  const handleStop = async () => {
    setStatusMsg(null);
    setSaving(true);
    try {
      const res = await fetch("/api/admin/countdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: false,
          label: label.trim() || "Launching in",
          infoText: infoText.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        setStatusMsg({ type: "err", text: data?.message || "Failed to stop countdown." });
        return;
      }
      setCurrent(data.countdown);
      setStatusMsg({
        type: "ok",
        text: "Countdown stopped and hidden from app.",
      });
    } catch {
      setStatusMsg({ type: "err", text: "Network error while stopping countdown." });
    } finally {
      setSaving(false);
    }
  };

  const isCurrentlyActive = Boolean(
    current?.enabled &&
      current?.targetAt &&
      new Date(current.targetAt).getTime() > nowTick
  );

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#0b0d12",
        color: "#f3f4f6",
        padding: "28px 20px",
        fontFamily: "system-ui, -apple-system, sans-serif",
      }}
    >
      <div style={{ maxWidth: 760, margin: "0 auto" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 24,
          }}
        >
          <div>
            <Link
              href="/admin"
              style={{ color: "#9ca3af", fontSize: 13, textDecoration: "none" }}
            >
              ← Back to Dashboard
            </Link>
            <h1 style={{ margin: "6px 0 0", fontSize: 24, fontWeight: 700 }}>
              Home Countdown Control
            </h1>
          </div>

          <span
            style={{
              padding: "6px 12px",
              borderRadius: 999,
              fontSize: 12,
              fontWeight: 600,
              background: isCurrentlyActive
                ? "rgba(0, 210, 180, 0.14)"
                : "rgba(156, 163, 175, 0.14)",
              color: isCurrentlyActive ? "#00D2B4" : "#9ca3af",
              border: `1px solid ${
                isCurrentlyActive ? "rgba(0, 210, 180, 0.35)" : "rgba(156, 163, 175, 0.25)"
              }`,
            }}
          >
            {loading
              ? "Loading..."
              : isCurrentlyActive
              ? `LIVE · ${formatPreviewRemaining(current?.targetAt || null)}`
              : "INACTIVE / HIDDEN"}
          </span>
        </div>

        {statusMsg && (
          <div
            style={{
              marginBottom: 18,
              padding: "12px 16px",
              borderRadius: 12,
              fontSize: 13.5,
              background:
                statusMsg.type === "ok"
                  ? "rgba(0, 210, 180, 0.12)"
                  : "rgba(239, 68, 68, 0.12)",
              border: `1px solid ${
                statusMsg.type === "ok" ? "rgba(0, 210, 180, 0.35)" : "rgba(239, 68, 68, 0.35)"
              }`,
              color: statusMsg.type === "ok" ? "#5eead4" : "#fca5a5",
            }}
          >
            {statusMsg.text}
          </div>
        )}

        {/* Live Pill Preview */}
        <div
          style={{
            background: "#12151e",
            border: "1px solid rgba(255,255,255,0.08)",
            borderRadius: 16,
            padding: 20,
            marginBottom: 20,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 10,
          }}
        >
          <span style={{ fontSize: 12, color: "#9ca3af", letterSpacing: 0.4 }}>
            APP PILL PREVIEW
          </span>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 14,
              padding: "10px 22px",
              borderRadius: 999,
              background: "linear-gradient(90deg, #061414 0%, #092020 100%)",
              border: "1px solid rgba(0, 210, 180, 0.42)",
              boxShadow: "0 4px 18px rgba(0, 210, 180, 0.10)",
            }}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#00D2B4"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="4" width="18" height="18" rx="3" />
              <line x1="16" y1="2" x2="16" y2="6" />
              <line x1="8" y1="2" x2="8" y2="6" />
              <line x1="3" y1="10" x2="21" y2="10" />
            </svg>
            <div
              style={{
                width: 1,
                height: 26,
                background: "rgba(255,255,255,0.14)",
              }}
            />
            <div style={{ display: "flex", flexDirection: "column", lineHeight: 1.25 }}>
              <span style={{ fontSize: 11.5, color: "#9ca3af", fontWeight: 500 }}>
                {label.trim() || "Launching in"}
              </span>
              <span
                style={{
                  fontSize: 16,
                  fontWeight: 700,
                  color: "#ffffff",
                  fontVariantNumeric: "tabular-nums",
                  letterSpacing: 0.3,
                }}
              >
                {formatPreviewRemaining(previewTargetIso)}
              </span>
            </div>
          </div>
        </div>

        {/* Form Card */}
        <div
          style={{
            background: "#12151e",
            border: "1px solid rgba(255,255,255,0.08)",
            borderRadius: 16,
            padding: 22,
            display: "flex",
            flexDirection: "column",
            gap: 18,
          }}
        >
          <div>
            <label style={{ display: "block", fontSize: 13, color: "#cbd5e1", marginBottom: 6 }}>
              Countdown Label
            </label>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Launching in"
              maxLength={60}
              style={{
                width: "100%",
                padding: "10px 12px",
                borderRadius: 10,
                background: "#0b0d12",
                border: "1px solid rgba(255,255,255,0.12)",
                color: "#fff",
                fontSize: 14,
              }}
            />
          </div>

          <div>
            <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
              <button
                type="button"
                onClick={() => setMode("duration")}
                style={{
                  padding: "7px 14px",
                  borderRadius: 8,
                  border: "1px solid rgba(255,255,255,0.12)",
                  background: mode === "duration" ? "#00D2B4" : "#0b0d12",
                  color: mode === "duration" ? "#041614" : "#cbd5e1",
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                Set Duration
              </button>
              <button
                type="button"
                onClick={() => setMode("datetime")}
                style={{
                  padding: "7px 14px",
                  borderRadius: 8,
                  border: "1px solid rgba(255,255,255,0.12)",
                  background: mode === "datetime" ? "#00D2B4" : "#0b0d12",
                  color: mode === "datetime" ? "#041614" : "#cbd5e1",
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                Set Exact Date & Time
              </button>
            </div>

            {mode === "duration" ? (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                <div>
                  <label style={{ display: "block", fontSize: 12, color: "#9ca3af", marginBottom: 4 }}>
                    Days
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={days}
                    onChange={(e) => setDays(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "10px 12px",
                      borderRadius: 10,
                      background: "#0b0d12",
                      border: "1px solid rgba(255,255,255,0.12)",
                      color: "#fff",
                      fontSize: 14,
                    }}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 12, color: "#9ca3af", marginBottom: 4 }}>
                    Hours
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={hours}
                    onChange={(e) => setHours(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "10px 12px",
                      borderRadius: 10,
                      background: "#0b0d12",
                      border: "1px solid rgba(255,255,255,0.12)",
                      color: "#fff",
                      fontSize: 14,
                    }}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: 12, color: "#9ca3af", marginBottom: 4 }}>
                    Minutes
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={minutes}
                    onChange={(e) => setMinutes(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "10px 12px",
                      borderRadius: 10,
                      background: "#0b0d12",
                      border: "1px solid rgba(255,255,255,0.12)",
                      color: "#fff",
                      fontSize: 14,
                    }}
                  />
                </div>
              </div>
            ) : (
              <div>
                <label style={{ display: "block", fontSize: 12, color: "#9ca3af", marginBottom: 4 }}>
                  Target End Date & Time (Local)
                </label>
                <input
                  type="datetime-local"
                  value={dateTimeLocal}
                  onChange={(e) => setDateTimeLocal(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: "#0b0d12",
                    border: "1px solid rgba(255,255,255,0.12)",
                    color: "#fff",
                    fontSize: 14,
                  }}
                />
              </div>
            )}
          </div>

          <div>
            <label style={{ display: "block", fontSize: 13, color: "#cbd5e1", marginBottom: 6 }}>
              Bottom Sheet Info Text (shown when user taps the countdown)
            </label>
            <textarea
              rows={4}
              value={infoText}
              onChange={(e) => setInfoText(e.target.value)}
              placeholder="Explain what is launching or ending when the timer finishes..."
              maxLength={1200}
              style={{
                width: "100%",
                padding: "10px 12px",
                borderRadius: 10,
                background: "#0b0d12",
                border: "1px solid rgba(255,255,255,0.12)",
                color: "#fff",
                fontSize: 14,
                resize: "vertical",
              }}
            />
          </div>

          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", paddingTop: 4 }}>
            <button
              type="button"
              disabled={saving}
              onClick={handlePublish}
              style={{
                flex: 1,
                minWidth: 180,
                padding: "12px 18px",
                borderRadius: 10,
                border: "none",
                background: "linear-gradient(90deg, #00E5C5, #00B89C)",
                color: "#041614",
                fontWeight: 700,
                fontSize: 14,
                cursor: saving ? "not-allowed" : "pointer",
                opacity: saving ? 0.7 : 1,
              }}
            >
              {saving ? "Publishing..." : "Publish Countdown"}
            </button>

            <button
              type="button"
              disabled={saving}
              onClick={handleStop}
              style={{
                padding: "12px 18px",
                borderRadius: 10,
                border: "1px solid rgba(239, 68, 68, 0.35)",
                background: "rgba(239, 68, 68, 0.12)",
                color: "#fca5a5",
                fontWeight: 600,
                fontSize: 14,
                cursor: saving ? "not-allowed" : "pointer",
                opacity: saving ? 0.7 : 1,
              }}
            >
              Stop & Hide
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
