import React from "react";

export const metadata = {
  title: "Terms of Service | READAPT",
  description: "Terms of Service for the READAPT mobile application.",
};

export default function TermsPage() {
  return (
    <main
      style={{
        minHeight: "100vh",
        background: "#07090e",
        color: "#e2e8f0",
        padding: "40px 20px",
        fontFamily: "system-ui, -apple-system, sans-serif",
        lineHeight: 1.7,
      }}
    >
      <div style={{ maxWidth: 760, margin: "0 auto" }}>
        <h1 style={{ fontSize: 30, fontWeight: 800, color: "#fff", marginBottom: 8 }}>
          Terms of Service
        </h1>
        <p style={{ color: "#94a3b8", fontSize: 14, marginBottom: 28 }}>
          Effective Date: December 2026 · READAPT
        </p>

        <section style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            1. Acceptance of Terms
          </h2>
          <p>
            By accessing or using the READAPT application, you agree to comply with these Terms
            of Service and all applicable laws.
          </p>
        </section>

        <section style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            2. Content & Intellectual Property
          </h2>
          <p>
            All books, chapters, audio tracks, and visual assets inside READAPT are protected by
            copyright. Offline downloads are licensed strictly for personal, non-commercial use
            inside the app and may not be redistributed.
          </p>
        </section>

        <section style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            3. User Accounts & Conduct
          </h2>
          <p>
            You are responsible for maintaining the security of your Google account used to sign
            in. Abuse, automated scraping, or attempts to bypass content protections may result in
            account suspension.
          </p>
        </section>

        <section>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            4. Contact
          </h2>
          <p>
            Questions regarding these terms can be sent to{" "}
            <a href="mailto:readaptsupport@gmail.com" style={{ color: "#5eead4" }}>
              readaptsupport@gmail.com
            </a>
            .
          </p>
        </section>
      </div>
    </main>
  );
}
