import React from "react";
import Link from "next/link";

export const metadata = {
  title: "Privacy Policy | READAPT",
  description: "Privacy Policy for the READAPT mobile application.",
};

export default function PrivacyPolicyPage() {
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
          Privacy Policy
        </h1>
        <p style={{ color: "#94a3b8", fontSize: 14, marginBottom: 28 }}>
          Effective Date: December 2026 · READAPT
        </p>

        <section style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            1. Information We Collect
          </h2>
          <p>
            When you sign in to READAPT using Google Sign-In, we collect your name, email
            address, and profile picture to create and manage your account. We also store your
            reading progress, saved chapters, streaks, bookmarks, and preferences so your data
            stays synced across sessions.
          </p>
        </section>

        <section style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            2. Analytics, Diagnostics & Notifications
          </h2>
          <p>
            We use Firebase Analytics and Firebase Crashlytics to understand app performance,
            diagnose crashes, and improve reading and audio playback reliability. If you grant
            notification permission, we send reading reminders and content updates.
          </p>
        </section>

        <section style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            3. Data Sharing & Security
          </h2>
          <p>
            We do not sell your personal information to third parties. Authentication tokens are
            stored securely on your device, and all communication with our servers uses HTTPS
            encryption.
          </p>
        </section>

        <section style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            4. Account & Data Deletion
          </h2>
          <p>
            You can delete your account directly inside the READAPT app under Settings → Delete
            Account, or anytime through our web portal:{" "}
            <Link href="/delete-account" style={{ color: "#5eead4", textDecoration: "underline" }}>
              Delete Account Portal
            </Link>
            .
          </p>
        </section>

        <section>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#00D2B4", marginBottom: 8 }}>
            5. Contact Us
          </h2>
          <p>
            For any privacy questions, contact us at{" "}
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
