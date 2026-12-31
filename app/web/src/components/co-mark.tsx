import Image from "next/image";

// Brand mark — the real SCOPE identity icon, sourced from
// /scope/temp/Identidade Visual SCOPE/…(3).png, trimmed and exported to
// public/brand/scope-icon.png. Never a generated/placeholder mark — see
// docs/ASSET-MAPPING.md.
export function CoMark({ size = 28 }: { size?: number }) {
  return (
    <Image
      src="/brand/scope-icon.png"
      alt="SCOPE"
      width={size}
      height={size}
      className="shrink-0 rounded-md object-cover"
      style={{ width: size, height: size }}
      priority
    />
  );
}
