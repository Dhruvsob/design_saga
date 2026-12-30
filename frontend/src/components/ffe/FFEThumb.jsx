import { useState } from "react";
import AuthImage from "../AuthImage";
import { safeExternalUrl } from "../../lib/url";

/**
 * Renders an FF&E item thumbnail cleanly:
 * - Authenticated studio uploads via AuthImage (blob with session header/cookie)
 * - Public client portal media or external http(s) scraped URLs via <img>
 * - Graceful Design Saga placeholder box: IMG / URL / SWATCH (matches D_1101 PDF)
 */
export default function FFEThumb({ item, size = "md", portalMode = false }) {
  const [extFailed, setExtFailed] = useState(false);
  const dim = size === "sm" ? "w-11 h-11" : size === "lg" ? "w-20 h-20" : "w-14 h-14";
  const url = item?.primary_image_url;
  const isExternal = Boolean(url && /^https?:\/\//i.test(url));
  const isPortalApi = Boolean(url && /^\/api\/portal\//.test(url));
  const badge = item?.item_type === "swatch" ? "SWATCH" : item?.product_url ? "URL" : "IMG";

  if (url && !extFailed) {
    if (isExternal) {
      const safe = safeExternalUrl(url);
      if (safe) {
        return (
          <img
            src={safe}
            alt={item?.title || "Item"}
            onError={() => setExtFailed(true)}
            className={`${dim} rounded-md object-cover border border-[var(--line)] bg-white shrink-0`}
          />
        );
      }
    }
    if (portalMode || isPortalApi) {
      return (
        <img
          src={url}
          alt={item?.title || "Item"}
          onError={() => setExtFailed(true)}
          className={`${dim} rounded-md object-cover border border-[var(--line)] bg-white shrink-0`}
        />
      );
    }
    return (
      <AuthImage
        src={url}
        alt={item?.title || "Item"}
        className={`${dim} rounded-md object-cover border border-[var(--line)] bg-white shrink-0`}
        fallbackClassName={`${dim} rounded-md border border-[var(--line)] shrink-0`}
      />
    );
  }

  return (
    <div
      className={`${dim} rounded-md border border-[var(--line-strong)] bg-[var(--surface-2)] flex items-center justify-center shrink-0 select-none`}
      title={badge === "SWATCH" ? "Material / Finish Swatch" : badge === "URL" ? "Product Link Item" : "No image yet"}
    >
      <span className="font-mono text-[9px] tracking-wider text-[var(--ink-3)] font-medium">{badge}</span>
    </div>
  );
}
