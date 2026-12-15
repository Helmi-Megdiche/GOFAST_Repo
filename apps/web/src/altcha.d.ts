// The ALTCHA widget (npm `altcha` 2.3.x, external build) ships no types for its sub-paths. Only what the
// contact form uses is declared: the module that defines the <altcha-widget> element, its worker, the
// global that builds the worker, and the element's props.
declare module "altcha/external";
declare module "altcha/worker";

// eslint-disable-next-line no-var -- a global must be declared with var
declare var altchaCreateWorker: (url?: string) => Worker;

declare namespace React {
  namespace JSX {
    interface IntrinsicElements {
      "altcha-widget": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        challengeurl?: string;
        strings?: string;
        hidefooter?: boolean;
        hidelogo?: boolean;
        workers?: number;
        auto?: "off" | "onfocus" | "onload" | "onsubmit";
      };
    }
  }
}
