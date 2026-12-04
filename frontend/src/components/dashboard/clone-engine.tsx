import { useId } from "react";
import type { gsap as Gsap } from "gsap";
import { useScene } from "@/hooks/use-scene";

function animateEngine(gsap: typeof Gsap, element: HTMLDivElement) {
  const select = gsap.utils.selector(element);
  return gsap
    .timeline({ repeat: -1 })
    .to(
      select(".engine-meridian"),
      {
        scaleX: 0.12,
        transformOrigin: "50% 50%",
        duration: 2,
        stagger: 0.3,
        yoyo: true,
        repeat: 1,
        ease: "sine.inOut",
      },
      0,
    )
    .to(
      select(".engine-orbit"),
      { rotation: 360, svgOrigin: "116 188", duration: 8, ease: "none" },
      0,
    )
    .fromTo(
      select(".engine-packet"),
      { x: 0, opacity: 0 },
      {
        x: 80,
        opacity: 1,
        duration: 1.5,
        stagger: 0.6,
        repeat: 3,
        repeatDelay: 0.2,
        ease: "power1.inOut",
      },
      0,
    )
    .to(
      select(".engine-core"),
      {
        scale: 1.08,
        transformOrigin: "50% 50%",
        duration: 1,
        yoyo: true,
        repeat: 7,
        ease: "sine.inOut",
      },
      0,
    )
    .to(
      select(".engine-page"),
      { y: -62, duration: 3, yoyo: true, repeat: 1, repeatDelay: 1, ease: "power1.inOut" },
      0,
    )
    .to(select(".engine-scan"), { y: 86, duration: 2, repeat: 3, ease: "none" }, 0);
}

/** Skeleton blocks of the rebuilt page, each drawn in once real progress passes its mark. */
const BLOCKS = { heading: 12, line1: 20, line2: 28, button: 40, cards: [52, 64, 76] } as const;

/** "https://site.ge/about/" → "site.ge/about", cut to fit the mock address bar. */
function addressLabel(url: string) {
  const bare = url.replace(/^https?:\/\//, "").replace(/\/$/, "");
  return bare.length > 30 ? `${bare.slice(0, 29)}…` : bare;
}

/**
 * Which part of the pipeline the real job is in: 0 discover (connect, crawl, assets),
 * 1 reconstruct (build), 2 workspace (save). -1 when idle/done (everything lit).
 */
function engineZone(stage: number, running: boolean) {
  if (!running) return -1;
  return stage <= 2 ? 0 : stage === 3 ? 1 : 2;
}

export function CloneEngine({
  domain,
  running,
  stage = 0,
  progress = running ? 0 : 100,
  currentUrl,
}: {
  domain: string;
  running: boolean;
  /** Index into CLONE_STAGES for the live job. */
  stage?: number;
  /** Real job progress (0–100): the browser mockup draws its blocks from it. */
  progress?: number;
  /** The page the cloner is capturing right now (from its log), shown in the address bar. */
  currentUrl?: string | undefined;
}) {
  const id = useId().replaceAll(":", "");
  const ref = useScene(animateEngine, running);
  const zone = engineZone(stage, running);
  const built = (at: number) => String(!running || progress >= at);
  return (
    <div
      ref={ref}
      className="demo-scanning-browser"
      data-running={String(running)}
      data-zone={zone}
    >
      <div className="flex items-center justify-between gap-4 border-b border-border px-5 py-4">
        <span className="min-w-0 truncate text-xs text-muted-foreground">{domain}</span>
        <span className="flex shrink-0 items-center gap-2 text-[10px] uppercase tracking-widest text-muted-foreground">
          {running && <span className="engine-live" aria-hidden="true" />}
          {running ? "AI rebuild · live" : "AI rebuild"}
        </span>
      </div>
      <svg
        viewBox="0 0 640 400"
        role="img"
        aria-label="A revolving source globe feeds pages into an AI reconstruction core, then into a scrolling editable workspace"
      >
        <defs>
          <clipPath id={`${id}-page`}>
            <rect x="444" y="138" width="156" height="116" rx="4" />
          </clipPath>
          <radialGradient id={`${id}-halo`}>
            <stop offset="0" stopColor="var(--foreground)" stopOpacity=".1" />
            <stop offset="1" stopColor="var(--foreground)" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle className="engine-halo" cx="320" cy="188" r="156" fill={`url(#${id}-halo)`} />
        <path d="M36 84h568M36 300h568" fill="none" stroke="var(--border)" />
        {/* Connectors: data marches along whichever link the live stage is using. */}
        <g fill="none" strokeDasharray="3 7">
          <path d="M188 188h92" stroke="var(--border)" />
          <path d="M364 188h68" stroke="var(--border)" />
          <path className="engine-flow" data-link="0" d="M188 188h92" stroke="var(--foreground)" />
          <path className="engine-flow" data-link="1" d="M364 188h68" stroke="var(--foreground)" />
        </g>
        <path d="m264 182 6 6-6 6m150-12 6 6-6 6" fill="none" stroke="var(--muted-foreground)" />

        <g className="engine-zone" data-zone="0">
          <circle
            className="engine-ping"
            cx="116"
            cy="188"
            r="68"
            fill="none"
            stroke="var(--foreground)"
          />
          <g fill="none" stroke="var(--foreground)" strokeWidth="1.25">
            <circle cx="116" cy="188" r="68" opacity=".5" />
            <ellipse className="engine-meridian" cx="116" cy="188" rx="44" ry="68" opacity=".4" />
            <ellipse className="engine-meridian" cx="116" cy="188" rx="20" ry="68" opacity=".6" />
            <ellipse cx="116" cy="188" rx="68" ry="24" opacity=".3" />
            <path d="M48 188h136M59 152h114M59 224h114" opacity=".2" />
          </g>
          <g className="engine-orbit" fill="none">
            <ellipse
              cx="116"
              cy="188"
              rx="84"
              ry="36"
              transform="rotate(-35 116 188)"
              stroke="var(--muted-foreground)"
              strokeDasharray="3 6"
              opacity=".45"
            />
            <circle cx="185" cy="145" r="4" fill="var(--foreground)" />
          </g>
        </g>
        <g fill="var(--foreground)">
          <rect className="engine-packet" x="192" y="185" width="10" height="6" rx="3" />
          <rect className="engine-packet" x="354" y="185" width="10" height="6" rx="3" />
        </g>

        <g className="engine-zone" data-zone="1">
          <circle
            className="engine-ring"
            cx="320"
            cy="188"
            r="54"
            fill="none"
            stroke="var(--muted-foreground)"
            strokeDasharray="2 10"
          />
          <g className="engine-core">
            <rect
              x="280"
              y="148"
              width="80"
              height="80"
              rx="24"
              fill="var(--card)"
              stroke="var(--muted-foreground)"
            />
            <rect
              x="290"
              y="158"
              width="60"
              height="60"
              rx="18"
              fill="none"
              stroke="var(--border)"
            />
            <g fill="none" stroke="var(--foreground)" strokeWidth="2" strokeLinejoin="round">
              <path className="engine-piece-a" d="M305 182h18v18h-18z" />
              <path className="engine-piece-b" d="M317 170h18v18h-18z" />
            </g>
          </g>
        </g>

        <g className="engine-zone" data-zone="2">
          <rect
            x="432"
            y="110"
            width="180"
            height="156"
            rx="12"
            fill="var(--background)"
            stroke="var(--border)"
          />
          <path d="M432 132h180" stroke="var(--border)" />
          <g fill="var(--muted-foreground)">
            <circle cx="446" cy="121" r="2" />
            <circle cx="454" cy="121" r="2" opacity=".6" />
            <circle cx="462" cy="121" r="2" opacity=".3" />
          </g>
          <g clipPath={`url(#${id}-page)`}>
            <g className="engine-page">
              <g className="engine-block" data-built={built(BLOCKS.heading)}>
                <rect x="448" y="146" width="88" height="7" rx="3" fill="var(--foreground)" />
              </g>
              <g className="engine-block" data-built={built(BLOCKS.line1)}>
                <path d="M448 166h140" stroke="var(--muted-foreground)" opacity=".4" />
              </g>
              <g className="engine-block" data-built={built(BLOCKS.line2)}>
                <path d="M448 176h104" stroke="var(--muted-foreground)" opacity=".4" />
              </g>
              <g className="engine-block" data-built={built(BLOCKS.button)}>
                <rect
                  x="448"
                  y="190"
                  width="64"
                  height="18"
                  rx="9"
                  fill="var(--foreground)"
                  opacity=".7"
                />
              </g>
              {BLOCKS.cards.map((at, i) => (
                <g key={at} className="engine-block" data-built={built(at)}>
                  <rect
                    x={448 + i * 50}
                    y="222"
                    width="42"
                    height="68"
                    rx="6"
                    fill="var(--card)"
                    stroke="var(--border)"
                  />
                  <path
                    d={`M${456 + i * 50} 240h26m-26 10h18`}
                    stroke="var(--muted-foreground)"
                    opacity=".5"
                  />
                </g>
              ))}
            </g>
            <path
              className="engine-scan"
              d="M444 142h156"
              stroke="var(--foreground)"
              strokeOpacity=".5"
            />
            <path
              className="engine-cursor"
              d="m568 206 3 20 5-7 8-2Z"
              fill="var(--foreground)"
              stroke="var(--background)"
            />
          </g>
        </g>

        {/* Address bar outside the dimmed zone: the real page being captured stays readable. */}
        <rect x="474" y="115" width="128" height="12" rx="6" fill="var(--accent)" />
        <text
          key={currentUrl || domain}
          className="engine-url"
          x="482"
          y="124"
          fontSize="8"
          fill={currentUrl ? "var(--foreground)" : "var(--muted-foreground)"}
        >
          {addressLabel(currentUrl || domain)}
        </text>

        {[
          { x: 116, title: "01 · Discover", sub: "Pages + assets" },
          { x: 320, title: "02 · Reconstruct", sub: "Structure + components" },
          { x: 522, title: "03 · Make it yours", sub: "Preview + export" },
        ].map((label, i) => (
          <g key={label.title} className="engine-label" data-zone={i} textAnchor="middle">
            <text x={label.x} y="326" fontSize="12" fill="var(--foreground)">
              {label.title}
            </text>
            <text x={label.x} y="348" fontSize="10" fill="var(--muted-foreground)">
              {label.sub}
            </text>
            <rect
              className="engine-label-bar"
              x={label.x - 24}
              y="362"
              width="48"
              height="2"
              rx="1"
              fill="var(--foreground)"
            />
          </g>
        ))}
        <text x="36" y="56" fill="var(--muted-foreground)" fontSize="10" letterSpacing="3">
          FROM SOURCE TO WORKSPACE
        </text>
        <text x="604" y="56" textAnchor="end" fill="var(--foreground)" fontSize="10">
          {running ? "PROCESSING" : "READY"}
        </text>
      </svg>
    </div>
  );
}
