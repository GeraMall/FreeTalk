import { useEffect, useId, useState } from 'react';
import emblem from '../../src-tauri/icons/app-icon-source.png';

const eyes = [
  {
    normal:
      'M124 128C124 120.5 127 114.5 131 114.5C135 114.5 138 120.5 138 128C138 135.5 135 141.5 131 141.5C127 141.5 124 135.5 124 128Z',
    happy:
      'M123 132C126 123 133 120 137 124C140 126 142 129 141 131C140 133 138 132 137 130C132 124 128 128 126 133Z',
  },
  {
    normal:
      'M160 117.5C160 110.6 162.4 105 165.5 105C168.6 105 171 110.6 171 117.5C171 124.4 168.6 130 165.5 130C162.4 130 160 124.4 160 117.5Z',
    happy:
      'M159 120C162 112 167 109 170 113C173 115 175 117 174 119C173 121 171 120 170 118C166 113 163 117 162 121Z',
  },
];

export function SubscriptionLogo() {
  const eyeShade = useId().replace(/:/g, '');
  const [reduced, setReduced] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  );
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!query) return;
    const changed = () => setReduced(query.matches);
    query.addEventListener?.('change', changed);
    return () => query.removeEventListener?.('change', changed);
  }, []);
  return (
    <span className="plus-logo-float">
      <svg viewBox="0 0 256 256" fill="none" aria-hidden="true">
        <defs>
          <radialGradient id={eyeShade}>
            <stop offset=".78" stopColor="#0c1121" />
            <stop offset="1" stopColor="#0c1121" stopOpacity="0" />
          </radialGradient>
        </defs>
        <image href={emblem} width="256" height="256" />
        <ellipse cx="133.8" cy="130.3" rx="15" ry="23" fill={`url(#${eyeShade})`} />
        <ellipse cx="168.6" cy="119.5" rx="14" ry="22" fill={`url(#${eyeShade})`} />
        {eyes.map(({ normal, happy }, index) => (
          <path
            key={index}
            d={normal}
            fill="#f3f6fd"
            transform={index ? 'translate(3.1 2)' : 'translate(2.8 2.3)'}
          >
            {!reduced && (
              <animate
                attributeName="d"
                values={`${normal};${normal};${happy};${happy};${normal};${normal}`}
                keyTimes="0;.64;.70;.82;.88;1"
                dur="20s"
                calcMode="spline"
                keySplines=".4 0 .2 1;.4 0 .2 1;.4 0 .2 1;.4 0 .2 1;.4 0 .2 1"
                repeatCount="indefinite"
              />
            )}
          </path>
        ))}
      </svg>
    </span>
  );
}
