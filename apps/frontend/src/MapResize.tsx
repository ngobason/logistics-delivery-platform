import { useEffect } from "react";
import { useMap } from "react-leaflet";

export function MapResize() {
  const map = useMap();
  useEffect(() => {
    const resize = () => {
      if (map.getContainer().clientWidth) map.invalidateSize({ pan: false });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(map.getContainer());
    window.addEventListener("workspace-resize", resize);
    const frame = requestAnimationFrame(resize);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("workspace-resize", resize);
    };
  }, [map]);
  return null;
}
