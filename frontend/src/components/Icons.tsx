import type { SVGProps } from "react";
import type { TripCondition, VehicleMode } from "../types";

type IconProps = SVGProps<SVGSVGElement> & { readonly size?: number };

export function IconBrandMark({ size = 24, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <rect width="28" height="28" rx="8" fill="url(#wf-grad)" />
      <path
        d="M7.5 18.5L11.8 11.2L15.4 16.4L20.5 9.5"
        stroke="#ffffff"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="7.5" cy="18.5" r="2.1" fill="#34d399" />
      <circle cx="20.5" cy="9.5" r="2.1" fill="#fbbf24" />
      <defs>
        <linearGradient id="wf-grad" x1="0" y1="0" x2="28" y2="28" gradientUnits="userSpaceOnUse">
          <stop stopColor="#059669" />
          <stop offset="1" stopColor="#064e3b" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function IconSwap({ size = 18, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M7 4V20M7 20L3.5 16.5M7 20L10.5 16.5M17 20V4M17 4L13.5 7.5M17 4L20.5 7.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconRadar({ size = 18, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.45" />
      <circle cx="12" cy="12" r="5" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.75" />
      <circle cx="12" cy="12" r="2" fill="currentColor" />
      <path d="M12 12L18.2 5.8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function IconSearch({ size = 18, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle cx="11" cy="11" r="6.8" stroke="currentColor" strokeWidth="2" />
      <path d="M16.2 16.2L20.5 20.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function IconPlus({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path d="M12 5V19M5 12H19" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
    </svg>
  );
}

export function IconMinus({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path d="M5 12H19" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
    </svg>
  );
}

export function IconLocate({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle cx="12" cy="12" r="6.5" stroke="currentColor" strokeWidth="1.9" />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
      <path
        d="M12 2.5V5.5M12 18.5V21.5M2.5 12H5.5M18.5 12H21.5"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IconSliders({ size = 18, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4 6H14M18 6H20M4 12H8M12 12H20M4 18H15M19 18H20"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
      <circle cx="16" cy="6" r="2.1" stroke="currentColor" strokeWidth="1.9" />
      <circle cx="10" cy="12" r="2.1" stroke="currentColor" strokeWidth="1.9" />
      <circle cx="17" cy="18" r="2.1" stroke="currentColor" strokeWidth="1.9" />
    </svg>
  );
}

export function IconSun({ size = 17, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle cx="12" cy="12" r="4.2" stroke="currentColor" strokeWidth="1.9" />
      <path
        d="M12 2.5V5M12 19V21.5M4.5 12H2M22 12H19.5M5.6 5.6L7.4 7.4M16.6 16.6L18.4 18.4M18.4 5.6L16.6 7.4M7.4 16.6L5.6 18.4"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IconMoon({ size = 17, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M20.2 14.6A8.2 8.2 0 0 1 9.4 3.8a8.3 8.3 0 1 0 10.8 10.8Z"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconArrowRight({ size = 14, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M3.2 8H12.8M12.8 8L8.9 4.2M12.8 8L8.9 11.8"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconClose({ size = 18, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M6.5 6.5L17.5 17.5M17.5 6.5L6.5 17.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IconChevronDown({ size = 14, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M3.5 5.75L8 10.25L12.5 5.75"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconCheck({ size = 14, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M3.5 8.5L6.5 11.5L12.8 4.8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconVehicle({
  mode,
  size = 15,
  ...props
}: IconProps & { readonly mode: string }) {
  if (mode === "walk" || mode === "walk_transfer") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
        <circle cx="12.5" cy="4.5" r="2" fill="currentColor" />
        <path
          d="M10 9.5L12.5 8L15.5 11.5L17.5 13M12.5 8L11 14L8 19.5M11 14L14.5 16.5L15.5 20.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (mode === "keke" || mode === "okada") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
        <circle cx="6.5" cy="17.5" r="2.6" stroke="currentColor" strokeWidth="1.9" />
        <circle cx="17.5" cy="17.5" r="2.6" stroke="currentColor" strokeWidth="1.9" />
        <path
          d="M6.5 17.5L10 10H15.5L17.5 17.5M9.5 14H16.5M14 7.5H16.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect x="4.5" y="4" width="15" height="13.5" rx="3" stroke="currentColor" strokeWidth="1.9" />
      <path d="M4.5 11H19.5M8 17.5V20M16 17.5V20" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="8.2" cy="14.5" r="1.1" fill="currentColor" />
      <circle cx="15.8" cy="14.5" r="1.1" fill="currentColor" />
    </svg>
  );
}

export function formatVehicleModeLabel(mode: string): string {
  const labels: Record<VehicleMode | "walk", string> = {
    bus: "Bus",
    minibus: "Mini-bus",
    keke: "Keke",
    shared_cab: "Drop / Cab",
    okada: "Bike (Okada)",
    intercity_sienna: "Sienna",
    walk: "Walk",
  };
  return labels[mode as VehicleMode | "walk"] ?? mode;
}

export function formatConditionLabel(condition: string): string {
  const labels: Record<TripCondition, string> = {
    normal: "Normal",
    rain: "Raining",
    traffic_gridlock: "Hold-up (Traffic)",
    fuel_surge: "Fuel Hike",
    late_night: "Night",
  };
  return labels[condition as TripCondition] ?? condition;
}

export function formatDurationMinutes(rawMinutes: number): string {
  const totalMinutes = Math.max(1, Math.round(rawMinutes));
  if (totalMinutes <= 59) {
    return `${totalMinutes} min`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remainingMinutes = totalMinutes % 60;
  const hourLabel = `${hours} ${hours === 1 ? "hr" : "hrs"}`;
  return remainingMinutes === 0 ? hourLabel : `${hourLabel} ${remainingMinutes} min`;
}
