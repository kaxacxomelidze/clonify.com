import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Loader2, LogOut, ShieldCheck, ShieldAlert } from "lucide-react";
import qrcode from "qrcode-generator";
import { ApiError, adminSecurityCall, setAdminToken, type AdminActivity } from "@/lib/api";

type Security = {
  twoFactor: boolean;
  username: string;
  captcha: "turnstile" | "built-in";
  activity: AdminActivity[];
};
type Setup = { secret: string; otpauth: string };

const ACTION_LABELS: Record<string, string> = {
  admin_login: "Signed in",
  admin_login_failed: "Failed sign-in",
  admin_logout: "Signed out",
  admin_logout_all: "Signed out everywhere",
  admin_2fa_on: "Two-step sign-in turned on",
  admin_2fa_off: "Two-step sign-in turned off",
  admin_username_set: "Username changed",
};

function when(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

/** A short device description from the user agent saved with the sign-in. */
function device(details: string) {
  const ua = details.split(" · ").slice(1).join(" · ");
  if (!ua) return "";
  const os = /iPhone|iPad/.test(ua)
    ? "iPhone/iPad"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X/.test(ua)
        ? "Mac"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "";
  return browser ? `${browser} · ${os}` : os;
}

function QrCode({ text }: { text: string }) {
  const svg = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 5, margin: 4, scalable: true });
  }, [text]);
  return (
    <div
      className="h-48 w-48 shrink-0 overflow-hidden rounded-xl bg-white p-1 [&_svg]:h-full [&_svg]:w-full"
      // The SVG is generated locally from the setup link; no user content.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function SecurityTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [data, setData] = useState<Security | null>(null);
  const [error, setError] = useState("");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [nameMsg, setNameMsg] = useState("");

  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) return onUnauthorized();
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    },
    [onUnauthorized],
  );

  const load = useCallback(() => {
    adminSecurityCall<Security>("security").then(setData).catch(fail);
  }, [fail]);
  useEffect(load, [load]);

  async function startSetup() {
    setError("");
    setBusy(true);
    try {
      setSetup(await adminSecurityCall<Setup>("2fa/setup", {}));
      setCode("");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const r = await adminSecurityCall<{ token: string }>(setup ? "2fa/enable" : "2fa/disable", {
        code,
      });
      // The server ended all older admin tokens; this browser continues with a new one.
      setAdminToken(r.token);
      setSetup(null);
      setDisabling(false);
      setCode("");
      load();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function logoutAll() {
    if (!window.confirm("Sign out of the admin panel on every device, including this one?")) return;
    setBusy(true);
    try {
      await adminSecurityCall("security/logout-all", {});
      onUnauthorized();
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  }

  if (!data) {
    return error ? (
      <p className="text-sm text-destructive">{error}</p>
    ) : (
      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
    );
  }

  const codeForm = (
    <form onSubmit={submitCode} className="mt-4 flex flex-wrap items-center gap-2">
      <input
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ""))}
        placeholder="123456"
        autoFocus
        className="h-10 w-40 rounded-lg border border-border bg-background px-3 text-center font-mono tracking-[0.3em] outline-none focus:border-foreground/40"
      />
      <button
        type="submit"
        disabled={busy || code.length !== 6}
        className="inline-flex h-10 items-center gap-2 rounded-lg bg-foreground px-4 text-sm font-semibold text-background disabled:opacity-60"
      >
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        {setup ? "Turn on" : "Turn off"}
      </button>
      <button
        type="button"
        onClick={() => {
          setSetup(null);
          setDisabling(false);
          setCode("");
          setError("");
        }}
        className="h-10 rounded-lg px-3 text-sm text-muted-foreground hover:text-foreground"
      >
        Cancel
      </button>
    </form>
  );

  return (
    <div className="grid min-w-0 grid-cols-1 gap-6">
      <section className="min-w-0 rounded-2xl border border-border p-5">
        <div className="flex min-w-0 items-start gap-3">
          {data.username ? (
            <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
          ) : (
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
          )}
          <div className="min-w-0">
            <h2 className="font-semibold">Username</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {data.username ? (
                <>
                  Sign-in needs the username <b className="text-foreground">{data.username}</b>, the
                  password
                  {data.twoFactor ? " and a phone code" : ""}.
                </>
              ) : (
                "Not set yet: the sign-in form accepts any username. Set one so the password alone isn't enough."
              )}{" "}
              Every attempt also needs a human check (
              {data.captcha === "turnstile" ? "Cloudflare Turnstile" : "built-in browser check"}).
            </p>
          </div>
        </div>
        <form
          className="mt-4 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setNameMsg("");
            setBusy(true);
            adminSecurityCall<{ username: string }>("security/username", { username: name })
              .then((r) => {
                setData((d) => (d ? { ...d, username: r.username } : d));
                setName("");
                setNameMsg("Saved. Use it the next time you sign in.");
              })
              .catch((err: unknown) => {
                if (err instanceof ApiError && err.status === 401) return onUnauthorized();
                setNameMsg(err instanceof ApiError ? err.message : "Couldn't save.");
              })
              .finally(() => setBusy(false));
          }}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={data.username ? "New username" : "Choose a username"}
            autoComplete="off"
            className="h-10 w-56 max-w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-foreground/40"
          />
          <button
            type="submit"
            disabled={busy || name.trim().length < 3}
            className="h-10 rounded-lg bg-foreground px-4 text-sm font-semibold text-background disabled:opacity-60"
          >
            {data.username ? "Change" : "Set username"}
          </button>
          {nameMsg && <span className="text-sm text-muted-foreground">{nameMsg}</span>}
        </form>
      </section>

      <section className="min-w-0 rounded-2xl border border-border p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            {data.twoFactor ? (
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
            ) : (
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
            )}
            <div className="min-w-0">
              <h2 className="font-semibold">Two-step sign-in</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {data.twoFactor
                  ? "On. Signing in needs the password and a code from your phone."
                  : "Off. Anyone with the admin password can sign in. Turn it on so a code from your phone is needed too."}
              </p>
            </div>
          </div>
          {!setup && !disabling && (
            <button
              type="button"
              disabled={busy}
              onClick={data.twoFactor ? () => setDisabling(true) : startSetup}
              className={
                data.twoFactor
                  ? "h-9 rounded-lg border border-border px-3 text-sm hover:bg-accent"
                  : "inline-flex h-9 items-center gap-2 rounded-lg bg-foreground px-3 text-sm font-semibold text-background disabled:opacity-60"
              }
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {data.twoFactor ? "Turn off" : "Turn on"}
            </button>
          )}
        </div>

        {setup && (
          <div className="mt-5 flex flex-col gap-5 sm:flex-row">
            <QrCode text={setup.otpauth} />
            <div className="min-w-0 text-sm">
              <ol className="list-decimal space-y-1.5 pl-5 text-muted-foreground">
                <li>
                  Open an authenticator app on your phone (Google Authenticator, Microsoft
                  Authenticator, 1Password…).
                </li>
                <li>Scan this QR code, or type the key below.</li>
                <li>Enter the 6-digit code the app shows.</li>
              </ol>
              <p className="mt-3 break-all rounded-lg bg-accent/40 px-3 py-2 font-mono text-xs">
                {setup.secret.replace(/(.{4})/g, "$1 ").trim()}
              </p>
              {codeForm}
            </div>
          </div>
        )}
        {disabling && (
          <div className="mt-4 text-sm text-muted-foreground">
            Enter a code from your authenticator app to turn two-step sign-in off.
            {codeForm}
          </div>
        )}
        {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
      </section>

      <section className="min-w-0 rounded-2xl border border-border p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-semibold">Sessions</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Admin sign-ins last 8 hours. If you see a sign-in you don&apos;t recognise, sign out
              everywhere and change ADMIN_PASSWORD.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={logoutAll}
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-border px-3 text-sm hover:bg-accent disabled:opacity-60"
          >
            <LogOut className="h-4 w-4" /> Sign out everywhere
          </button>
        </div>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[520px] text-left text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="py-2 pr-3 font-medium">When</th>
                <th className="py-2 pr-3 font-medium">What</th>
                <th className="py-2 pr-3 font-medium">Device</th>
                <th className="py-2 font-medium">IP</th>
              </tr>
            </thead>
            <tbody>
              {data.activity.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-3 text-muted-foreground">
                    No admin sign-ins recorded yet.
                  </td>
                </tr>
              )}
              {data.activity.map((a, i) => (
                <tr key={`${a.at}-${i}`} className="border-t border-border">
                  <td className="py-2 pr-3 whitespace-nowrap">{when(a.at)}</td>
                  <td
                    className={
                      a.action === "admin_login_failed" ? "py-2 pr-3 text-destructive" : "py-2 pr-3"
                    }
                  >
                    {ACTION_LABELS[a.action] || a.action}
                    {a.action === "admin_login_failed"
                      ? ` (${a.details.split(" · ")[0] || "failed"})`
                      : ""}
                  </td>
                  <td className="py-2 pr-3 text-muted-foreground">{device(a.details)}</td>
                  <td className="py-2 font-mono text-xs text-muted-foreground">{a.ip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
