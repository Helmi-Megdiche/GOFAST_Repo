import { useEffect, useRef } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@fastgo/ui";

/**
 * A signature drawn with a finger or a pen (pointer events, so mouse and touch work). The canvas is labelled and a visible line says
 * what to do; "Effacer" starts again. The drawing is read back as a PNG by the parent (`canvasRef`). Keyboard users use the code path.
 */
export function SignaturePad({
  canvasRef,
  signed,
  onSignedChange,
  disabled,
}: {
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  signed: boolean;
  onSignedChange: (signed: boolean) => void;
  disabled: boolean;
}) {
  const t = useTranslations("driverApp.deliveryProof");
  const drawing = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const box = canvas.getBoundingClientRect();
    // The drawing buffer follows the displayed size once, so strokes land under the finger.
    canvas.width = Math.max(1, Math.round(box.width));
    canvas.height = Math.max(1, Math.round(box.height));
  }, [canvasRef]);

  function point(event: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = event.currentTarget;
    const box = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - box.left) * canvas.width) / box.width,
      y: ((event.clientY - box.top) * canvas.height) / box.height,
    };
  }

  function start(event: React.PointerEvent<HTMLCanvasElement>) {
    if (disabled) return;
    const context = event.currentTarget.getContext("2d");
    if (context === null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drawing.current = true;
    const { x, y } = point(event);
    context.lineWidth = 3;
    context.lineCap = "round";
    context.strokeStyle = "black";
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(x + 0.1, y + 0.1);
    context.stroke();
    onSignedChange(true);
  }

  function move(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    const context = event.currentTarget.getContext("2d");
    if (context === null) return;
    const { x, y } = point(event);
    context.lineTo(x, y);
    context.stroke();
  }

  function clear() {
    const canvas = canvasRef.current;
    canvas?.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    onSignedChange(false);
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted">{t("sigHelp")}</p>
      <canvas
        ref={canvasRef}
        aria-label={t("sigLabel")}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={() => (drawing.current = false)}
        onPointerCancel={() => (drawing.current = false)}
        className="h-40 w-full touch-none rounded-lg border-[1.5px] border-dashed border-field-border bg-white"
      />
      <Button type="button" variant="secondary" disabled={disabled || !signed} onClick={clear}>
        {t("sigClear")}
      </Button>
    </div>
  );
}
