import type { SVGProps } from "react";

export type IconName =
  | "plus"
  | "x"
  | "chevronRight"
  | "chevronDown"
  | "database"
  | "folder"
  | "table"
  | "view"
  | "materializedView"
  | "column"
  | "index"
  | "constraint"
  | "trigger"
  | "play"
  | "stop"
  | "refresh"
  | "search"
  | "edit"
  | "trash"
  | "copy"
  | "expand"
  | "alert"
  | "check"
  | "plug"
  | "unplug"
  | "lock"
  | "explain"
  | "format"
  | "code"
  | "download"
  | "upload"
  | "history"
  | "arrowUpRight"
  | "filter"
  | "stats"
  | "activity";

type IconProps = Omit<SVGProps<SVGSVGElement>, "name"> & {
  name: IconName;
  size?: number;
};

export function Icon({ name, size = 12, ...props }: IconProps) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 12 12",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.35,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    ...props,
  };

  switch (name) {
    case "plus":
      return (
        <svg {...common}>
          <path d="M6 2v8M2 6h8" />
        </svg>
      );
    case "x":
      return (
        <svg {...common}>
          <path d="M3 3l6 6M9 3L3 9" />
        </svg>
      );
    case "chevronRight":
      return (
        <svg {...common}>
          <path d="M4.5 2.5L8 6l-3.5 3.5" />
        </svg>
      );
    case "chevronDown":
      return (
        <svg {...common}>
          <path d="M2.5 4.5L6 8l3.5-3.5" />
        </svg>
      );
    case "database":
      return (
        <svg {...common}>
          <ellipse cx="6" cy="2.8" rx="4" ry="1.5" />
          <path d="M2 2.8v6.4c0 .83 1.8 1.5 4 1.5s4-.67 4-1.5V2.8" />
          <path d="M2 6c0 .83 1.8 1.5 4 1.5s4-.67 4-1.5" />
        </svg>
      );
    case "folder":
      return (
        <svg {...common}>
          <path d="M1.5 3.2c0-.4.3-.7.7-.7h2.4l1 1.1h4.2c.4 0 .7.3.7.7v4.5c0 .4-.3.7-.7.7H2.2c-.4 0-.7-.3-.7-.7V3.2z" />
        </svg>
      );
    case "table":
      return (
        <svg {...common}>
          <rect x="1.5" y="2" width="9" height="8" rx="1" />
          <path d="M1.5 4.5h9M1.5 7.2h9M5 2v8" />
        </svg>
      );
    case "view":
      return (
        <svg {...common}>
          <path d="M1 6s2-3.2 5-3.2S11 6 11 6s-2 3.2-5 3.2S1 6 1 6z" />
          <circle cx="6" cy="6" r="1.3" />
        </svg>
      );
    case "materializedView":
      return (
        <svg {...common}>
          <rect x="1.5" y="2.2" width="9" height="7.6" rx="1" />
          <path d="M1.5 4.6h9M4.2 4.6v5.2M7.8 4.6v5.2" />
          <path d="M3 1.2h6" />
        </svg>
      );
    case "column":
      return (
        <svg {...common}>
          <rect x="1.8" y="2" width="8.4" height="8" rx="1" />
          <path d="M6 2v8" />
        </svg>
      );
    case "index":
      return (
        <svg {...common}>
          <path d="M2 3h8M2 6h6M2 9h4" />
        </svg>
      );
    case "constraint":
      return (
        <svg {...common}>
          <circle cx="4.2" cy="7.8" r="2.2" />
          <path d="M5.9 6.1L9.8 2.2M8.2 3.8l1.4 1.4" />
        </svg>
      );
    case "trigger":
      return (
        <svg {...common}>
          <path d="M6.5 1.2L2.4 6.5h3.1l-.5 4.3 4.1-5.3H6l.5-4.3z" />
        </svg>
      );
    case "play":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <path d="M3.4 2.1l6.2 3.9-6.2 3.9V2.1z" />
        </svg>
      );
    case "stop":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <rect x="2.4" y="2.4" width="7.2" height="7.2" rx="1.2" />
        </svg>
      );
    case "refresh":
      return (
        <svg {...common}>
          <path d="M9.8 4.2A4 4 0 102 6.4" />
          <path d="M9.9 1.8v2.6H7.3" />
        </svg>
      );
    case "search":
      return (
        <svg {...common}>
          <circle cx="5.1" cy="5.1" r="3.1" />
          <path d="M7.4 7.4l3.1 3.1" />
        </svg>
      );
    case "edit":
      return (
        <svg {...common}>
          <path d="M7.7 1.9l2.4 2.4L4.2 10.2H1.8V7.8l5.9-5.9z" />
        </svg>
      );
    case "trash":
      return (
        <svg {...common}>
          <path d="M2 3.2h8M4.3 3.2V1.9h3.4v1.3M3 3.2l.5 7h5l.5-7M5 5v3.4M7 5v3.4" />
        </svg>
      );
    case "copy":
      return (
        <svg {...common}>
          <rect x="4.2" y="4.2" width="6" height="6" rx="1" />
          <path d="M7.8 4.2V2.8c0-.55-.45-1-1-1h-4c-.55 0-1 .45-1 1v4c0 .55.45 1 1 1h1.4" />
        </svg>
      );
    case "expand":
      return (
        <svg {...common}>
          <path d="M7.2 1.8h3v3M10.2 1.8L6.6 5.4M4.8 10.2h-3v-3M1.8 10.2l3.6-3.6" />
        </svg>
      );
    case "alert":
      return (
        <svg {...common}>
          <path d="M6 1.6l4.7 8H1.3l4.7-8z" />
          <path d="M6 4.7v2.4M6 8.7v.1" />
        </svg>
      );
    case "check":
      return (
        <svg {...common}>
          <path d="M2 6.3l2.5 2.4L10 2.8" />
        </svg>
      );
    case "plug":
      return (
        <svg {...common}>
          <path d="M4 1.5v2.6M8 1.5v2.6M2.5 4.1h7v2.3a3.5 3.5 0 01-7 0V4.1zM6 9.9v1.1" />
        </svg>
      );
    case "unplug":
      return (
        <svg {...common}>
          <path d="M4 1.5v2.2M8 1.5v2.2M2.5 3.7h7v1.8a3.5 3.5 0 01-7 0V3.7z" />
          <path d="M1.5 10.5l9-9" />
        </svg>
      );
    case "lock":
      return (
        <svg {...common}>
          <rect x="2.2" y="5.2" width="7.6" height="5.2" rx="1" />
          <path d="M3.8 5.2V3.7a2.2 2.2 0 014.4 0v1.5M6 7.2v1.3" />
        </svg>
      );
    case "explain":
      return (
        <svg {...common}>
          <rect x="1.4" y="1.5" width="3.4" height="2.4" rx="0.6" />
          <rect x="7.2" y="4.8" width="3.4" height="2.4" rx="0.6" />
          <rect x="7.2" y="8.1" width="3.4" height="2.4" rx="0.6" />
          <path d="M4.8 2.7h1.3c0 3.5-.5 3.4-.5 3.4h1.6M5.6 6.1v3.2h1.6" />
        </svg>
      );
    case "format":
      return (
        <svg {...common}>
          <path d="M1.8 2.4h8.4M3 4.8h6M1.8 7.2h8.4M3 9.6h6" />
        </svg>
      );
    case "code":
      return (
        <svg {...common}>
          <path d="M4.2 3.2L1.8 6l2.4 2.8M7.8 3.2L10.2 6l-2.4 2.8M6.7 2.4L5.3 9.6" />
        </svg>
      );
    case "download":
      return (
        <svg {...common}>
          <path d="M6 1.5v6M3.6 5.2L6 7.6l2.4-2.4M2 9.5h8" />
        </svg>
      );
    case "upload":
      return (
        <svg {...common}>
          <path d="M6 8.5v-6M3.6 4.8L6 2.4l2.4 2.4M2 10.5h8" />
        </svg>
      );
    case "history":
      return (
        <svg {...common}>
          <path d="M2.2 4.2A4.2 4.2 0 116 10.1" />
          <path d="M2 1.8v2.6h2.6M6 3.5V6l1.7 1.2" />
        </svg>
      );
    case "arrowUpRight":
      return (
        <svg {...common}>
          <path d="M3.2 8.8L8.8 3.2M4.4 3.2h4.4v4.4" />
        </svg>
      );
    case "filter":
      return (
        <svg {...common}>
          <path d="M1.7 2.3h8.6L7.2 6.3v3.1L4.8 8.2V6.3L1.7 2.3z" />
        </svg>
      );
    case "stats":
      return (
        <svg {...common}>
          <path d="M2.2 10V6.2M5.2 10V3M8.2 10V5M10.2 10V1.8" />
        </svg>
      );
    case "activity":
      return (
        <svg {...common}>
          <path d="M1.4 6h2.1l1.4-3.6 2.2 7.2 1.4-3.6h2.1" />
        </svg>
      );
  }
}
