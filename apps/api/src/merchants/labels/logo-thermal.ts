// PRO-06: the logo in one colour (the LOGO of logo.ts, thresholded), one pixel per dot of a 203 dpi printer: a thermal head prints no grey.
export const THERMAL_LOGO = {
  width: 376,
  height: 78,
  png: Buffer.from(
    [
      "iVBORw0KGgoAAAANSUhEUgAAAXgAAABOAQAAAAACsjAPAAAC2UlEQVR4nOWWP27bMBSHP9JCrCGINWZoG+YGWQsEiI7SnsTMQQrkEB060mgPkBuUBjKkGx1kkFtJ",
      "7CBSf9IkprYAfYAhWvrw+Ps9PlEUnlkh5+Fvmb+byX9JmsDHaLnyh0P09d/nKzdHzz2Ps/Tf0CTwvZ4mgzObnv8RuJ+h5xb4nSAoFgqAdXI9mwxSDEQ9XS0PG4j8",
      "LaQZGMtPMBDyR96k6glRzuQPxtvkvZ7HtzfpfCOEUL/6G9tiJ0ohPiuBUI2QG71/X+w+ivw62xfbUlIDbt/zNvy8GHaYykFNowFJBfwZT+lwUDgJLUh0BVRk8KOy",
      "ZaiP6WkDVEAL+DpOWoIGjA78xcSUh7zOPOhJR1n6+p/0N3W4VPk4gyYXVtbXSHJg8oxLFh4KFoZVDSgMV44CL8lYeoZ+xnfTknV/i+4igpLs337I4kCRKUDgJNoB",
      "nLe9fhGplopLmkxSgq22YQI2ZzjIIz+sVw7fjgB0O/iXoLDoIvJVxGviuz8YKD1AU5ZM+/nDCGpjYUemNCryOcC5hqroVqgeYEv0WJbIRgghiiMAPoUnall3SfSV",
      "lUCb27XpHsl6kG9Pwd0BBioMGDeYapeAnuh3ofa+znFBku9dh/wj/nERRxVWgb8m+Axhev4WoMVgqYG9pLQ8wKZoJALFtcrXADIDyL8CeK1iOmmKfnIzkoCUAEW3",
      "ljcFpu16Q2sHmR2UvOsGWffB2HSGe/leAORw8iDpt1XR67/oyuAGbznVk7cOdN++xwAoi6eGlQccPpbTw7orSMwfnE2sPRvj+ouEbXHMH7UHcSTshFAA5PXrbOBd",
      "/I4Wc84DgLJJ/ECVSbwi7A8/D+PgvYWl18Dx6DT3UuC9g5XvRC0O8llY/VOA2ISv6wdg+sK/qr8LDYiDcobz51bBsno57xM9vOtNpPGLNPlDxU2K/NH5eVckyB/1",
      "23GK/OE8PBmm5Od7Ap6W9Pn8/wX/F/kq+EliLs28AAAAAElFTkSuQmCC",
    ].join(""),
    "base64",
  ),
};
