/** The moving background, behind every page (app/backdrop.css). Drawn by CSS alone: no script, no image. */
export function Backdrop() {
  return (
    <div className="bk" aria-hidden="true">
      <i className="bk-warm" />
      <i className="bk-cool" />
      <div className="bk-map">
        <i className="bk-x bk-x1" />
        <i className="bk-y bk-y1" />
        <i className="bk-x bk-x2 bk-wide" />
        <i className="bk-y bk-y2 bk-wide" />
      </div>
    </div>
  );
}
