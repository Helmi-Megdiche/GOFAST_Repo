import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Logo } from "./logo";

it("ESP-07: on a light surface both logos are there and the tokens show one", () => {
  const html = renderToStaticMarkup(<Logo variant="on-light" />);
  expect(html).toMatch(/logo-light\.png[^>]*\[display:var\(--fg-logo-navy\)\]/);
  expect(html).toMatch(/logo-dark\.png[^>]*\[display:var\(--fg-logo-white\)\]/);
});

it("ESP-07: on navy the white logo stays in both modes", () => {
  const html = renderToStaticMarkup(<Logo variant="on-dark" />);
  expect(html.match(/<img/g)).toHaveLength(1);
  expect(html).toContain("logo-dark.png");
});
