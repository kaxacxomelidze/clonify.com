import { useSiteLanguage } from "@/hooks/use-site-language";

const PORTRAITS = [
  { src: "/portraits/creator-01.jpg", position: "50% 50%", origin: "50% 0%", scale: 1.65 },
  { src: "/portraits/creator-02.jpg", position: "50% 55%", origin: "50% 50%", scale: 1.75 },
  { src: "/portraits/creator-03.jpg", position: "55% 52%", origin: "50% 50%", scale: 1.45 },
];

export function HeroProof() {
  const { t: tr } = useSiteLanguage();
  return (
    <div className="hero-proof" data-hero-reveal>
      <div className="proof-stack">
        {/* Decorative only: the portraits are not clickable and open nothing. */}
        {PORTRAITS.map((portrait) => (
          <span key={portrait.src} className="proof-avatar" aria-hidden="true">
            <img
              src={portrait.src}
              alt=""
              width={44}
              height={44}
              decoding="async"
              style={{
                objectPosition: portrait.position,
                transformOrigin: portrait.origin,
                transform: `scale(${portrait.scale})`,
              }}
            />
          </span>
        ))}
      </div>
      <p>
        <strong>{tr("Trusted by ambitious creators.")}</strong>
        <br />
        <span>{tr("Built for what comes next.")}</span>
      </p>
    </div>
  );
}
