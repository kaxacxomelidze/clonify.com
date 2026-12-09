import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { ApiError, adminLogin, fetchAdminChallenge, type AdminChallenge } from "@/lib/api";
import { Turnstile } from "@/components/site/turnstile";

function leadingZeroBits(bytes: Uint8Array) {
  let n = 0;
  for (const b of bytes) {
    if (b === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(b) - 24;
  }
  return n;
}

/** Finds a nonce whose SHA-256 with the challenge starts with `bits` zero bits. */
async function solvePow(challenge: string, bits: number, cancelled: () => boolean) {
  const enc = new TextEncoder();
  for (let i = 0; ; i++) {
    if (i % 2000 === 0 && cancelled()) return "";
    const nonce = i.toString(36);
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(`${challenge}:${nonce}`));
    if (leadingZeroBits(new Uint8Array(digest)) >= bits) return `${challenge}:${nonce}`;
  }
}

type Captcha = { ready: boolean; pow?: string; turnstileToken?: string };

const inputClass =
  "w-full rounded-xl border border-border bg-background px-4 py-3 text-sm outline-none focus:border-foreground/40";

export function AdminLogin({ onSuccess }: { onSuccess: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [ticket, setTicket] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<AdminChallenge | null>(null);
  const [captcha, setCaptcha] = useState<Captcha>({ ready: false });
  const round = useRef(0);

  // A fresh human check for every password attempt (each one works once).
  const newChallenge = useCallback(() => {
    const id = ++round.current;
    setCaptcha({ ready: false });
    setChallenge(null);
    fetchAdminChallenge()
      .then((c) => {
        if (id !== round.current) return;
        setChallenge(c);
        if (c.provider === "pow") {
          if (!globalThis.crypto?.subtle) {
            setError("Open this page over https to sign in.");
            return;
          }
          void solvePow(c.challenge, c.bits, () => id !== round.current).then((pow) => {
            if (pow && id === round.current) setCaptcha({ ready: true, pow });
          });
        }
      })
      .catch(() => {
        if (id === round.current) setError("Couldn't load the human check — reload the page.");
      });
  }, []);

  useEffect(() => {
    newChallenge();
    return () => {
      round.current++;
    };
  }, [newChallenge]);

  const onTurnstile = useCallback((token: string) => {
    setCaptcha(token ? { ready: true, turnstileToken: token } : { ready: false });
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (ticket) await adminLogin({ ticket, code });
      else
        await adminLogin({
          username: username.trim(),
          password,
          ...(captcha.pow ? { pow: captcha.pow } : {}),
          ...(captcha.turnstileToken ? { turnstileToken: captcha.turnstileToken } : {}),
        });
      onSuccess();
    } catch (err) {
      const data = (err instanceof ApiError ? err.data : undefined) as
        { needsCode?: boolean; ticket?: string; restart?: boolean } | undefined;
      if (data?.needsCode && data.ticket) {
        // Password step passed: the code alone finishes the sign-in.
        if (ticket) setError(err instanceof ApiError ? err.message : "Wrong code.");
        setTicket(data.ticket);
        setPassword("");
        setCode("");
        return;
      }
      setError(err instanceof ApiError ? err.message : "Login failed.");
      setCode("");
      if (data?.restart) setTicket("");
      if (!ticket || data?.restart) newChallenge();
    } finally {
      setBusy(false);
    }
  }

  const codeStep = !!ticket;
  const canSubmit = codeStep ? code.length === 6 : !!username.trim() && !!password && captcha.ready;

  return (
    <main className="grid min-h-screen place-items-center bg-background px-4 text-foreground">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-2xl border border-border bg-accent/20 p-6"
      >
        <h1 className="text-lg font-semibold">Clonyfy admin</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {codeStep
            ? "Enter the 6-digit code from your authenticator app."
            : "Sign in to continue."}
        </p>
        {codeStep ? (
          <input
            key="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ""))}
            placeholder="123456"
            aria-label="6-digit code"
            autoFocus
            className={`${inputClass} mt-5 text-center font-mono text-lg tracking-[0.4em]`}
          />
        ) : (
          <div className="mt-5 grid gap-3">
            <input
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Username"
              aria-label="Username"
              autoFocus
              className={inputClass}
            />
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password"
              aria-label="Password"
              className={inputClass}
            />
            {challenge?.provider === "turnstile" ? (
              <Turnstile key={round.current} sitekey={challenge.sitekey} onToken={onTurnstile} />
            ) : (
              <div
                className="flex items-center gap-2 rounded-xl border border-border bg-background px-4 py-3 text-sm text-muted-foreground"
                aria-live="polite"
              >
                {captcha.ready ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-emerald-500" /> Human check passed
                  </>
                ) : (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> Checking this browser…
                  </>
                )}
              </div>
            )}
          </div>
        )}
        {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
        <button
          type="submit"
          disabled={busy || !canSubmit}
          className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-foreground py-3 text-sm font-semibold text-background disabled:opacity-60"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />} {codeStep ? "Verify" : "Sign in"}
        </button>
        {codeStep && (
          <button
            type="button"
            onClick={() => {
              setTicket("");
              setCode("");
              setError("");
              newChallenge();
            }}
            className="mt-2 w-full py-2 text-xs text-muted-foreground hover:text-foreground"
          >
            Start over
          </button>
        )}
      </form>
    </main>
  );
}
