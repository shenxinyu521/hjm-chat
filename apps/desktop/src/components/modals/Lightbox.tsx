import { useEffect } from "react";
import { Download, X } from "lucide-react";
import { useUIStore } from "../../stores/uiStore";
import { Icon, IconButton } from "../common";

function downloadHref(url: string) {
  return url + (url.includes("?") ? "&download=true" : "?download=true");
}

export function Lightbox() {
  const image = useUIStore((s) => s.lightboxUrl);
  const close = useUIStore((s) => s.closeLightbox);

  useEffect(() => {
    if (!image) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [image, close]);

  if (!image) return null;
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={"预览图片 " + image.filename}
      onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
      <figure className="lightbox-stage">
        <img src={image.url} alt={image.filename} />
      </figure>
      <div className="lightbox-hud">
        <span className="truncate">{image.filename}</span>
        <div className="lightbox-actions">
          <a className="button small" href={downloadHref(image.url)} download={image.filename} target="_blank" rel="noreferrer">
            <Icon icon={Download} size={14} />下载原图
          </a>
          <IconButton icon={X} label="关闭预览" onClick={close} />
        </div>
      </div>
    </div>
  );
}
