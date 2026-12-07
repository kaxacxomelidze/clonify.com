/**
 * Decorative line-art behind the guided flow: concentric hairline rings with slow travelling dots,
 * the same vocabulary as the site's orbit scene. Purely visual (aria-hidden, no pointer events).
 */
export function FlowOrbit() {
  return (
    <div className="flow-orbit" aria-hidden="true">
      <svg viewBox="0 0 800 800" fill="none">
        <circle className="ring" cx="400" cy="400" r="118" />
        <circle className="ring" cx="400" cy="400" r="205" />
        <circle className="ring" cx="400" cy="400" r="292" />
        <circle className="ring" cx="400" cy="400" r="380" strokeDasharray="2 7" />
        <g className="spin">
          <circle className="dot" cx="605" cy="400" r="4.5" />
          <circle className="dot-dim" cx="195" cy="400" r="3" />
        </g>
        <g className="spin-slow">
          <circle className="dot" cx="400" cy="108" r="3.5" />
          <circle className="dot-dim" cx="400" cy="692" r="4" />
          <circle className="dot-dim" cx="780" cy="400" r="2.5" />
        </g>
        {/* corner registration marks, as on the site's export graphic */}
        {[
          [60, 60],
          [740, 60],
          [60, 740],
          [740, 740],
        ].map(([x, y]) => (
          <path
            key={`${x}-${y}`}
            d={`M${x! - 7} ${y}H${x! + 7}M${x} ${y! - 7}V${y! + 7}`}
            className="ring"
          />
        ))}
      </svg>
    </div>
  );
}
