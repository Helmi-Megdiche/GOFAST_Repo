import type { ExpressionSpecification, StyleSpecification } from "maplibre-gl";
import { tilesUrl } from "./tiles";

/**
 * The street map's style (CMD-02), for the Protomaps basemap v4 layers. Every colour is a token of
 * packages/ui, read from the CSS variables; names are drawn by MapLibre with the device's fonts,
 * so nothing is asked from another host (no glyphs, no sprite).
 */
export const ROADS_LAYER = "roads";

/**
 * The names to try for the page's language, first found first. The local name is Arabic in most of
 * Tunisia, so English falls back on French (the street signs' other language) before it.
 */
export const nameKeys = (locale: string): string[] =>
  locale === "ar"
    ? ["name:ar", "name"]
    : locale === "en"
      ? ["name:en", "name:fr", "name"]
      : ["name:fr", "name"];

export const nameExpression = (locale: string): ExpressionSpecification => [
  "coalesce",
  ...nameKeys(locale).map((key): ExpressionSpecification => ["get", key]),
];

const kinds = (...list: string[]): ExpressionSpecification => [
  "in",
  ["get", "kind"],
  ["literal", list],
];
const ROADS = kinds("highway", "major_road", "minor_road", "path", "other");

/** Width by road kind, growing with the zoom; `extra` for the casing under it. */
const roadWidth = (extra: number): ExpressionSpecification => {
  const by = (major: number, minor: number, path: number): ExpressionSpecification => [
    "match",
    ["get", "kind"],
    ["highway", "major_road"],
    major + extra,
    "minor_road",
    minor + extra,
    path + extra,
  ];
  return [
    "interpolate",
    ["exponential", 1.6],
    ["zoom"],
    10,
    by(1.2, 0.4, 0.2),
    14,
    by(5, 2.5, 1),
    16,
    by(11, 7, 2.5),
    19,
    by(34, 24, 8),
  ];
};

export function streetStyle(
  color: (token: string) => string,
  locale: string,
  origin: string,
): StyleSpecification {
  const ground = color("--fg-map");
  const road = color("--fg-map-road");
  const park = color("--fg-map-park");
  const water = color("--fg-map-water");
  const label = { "text-color": color("--fg-muted"), "text-halo-color": road };
  const source = "base";
  return {
    version: 8,
    sources: { [source]: { type: "vector", url: `pmtiles://${new URL(tilesUrl(), origin).href}` } },
    layers: [
      { id: "ground", type: "background", paint: { "background-color": ground } },
      {
        id: "green",
        type: "fill",
        source,
        "source-layer": "landuse",
        filter: kinds("park", "forest", "wood", "grass", "cemetery", "garden", "pitch"),
        paint: { "fill-color": park },
      },
      {
        id: "water",
        type: "fill",
        source,
        "source-layer": "water",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: { "fill-color": water },
      },
      {
        id: "rivers",
        type: "line",
        source,
        "source-layer": "water",
        filter: ["==", ["geometry-type"], "LineString"],
        paint: { "line-color": water, "line-width": 1.5 },
      },
      {
        id: "buildings",
        type: "fill",
        source,
        "source-layer": "buildings",
        minzoom: 15,
        paint: { "fill-color": color("--fg-map-building") },
      },
      {
        id: "casing",
        type: "line",
        source,
        "source-layer": "roads",
        filter: ROADS,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": color("--fg-map-casing"), "line-width": roadWidth(2) },
      },
      {
        id: ROADS_LAYER,
        type: "line",
        source,
        "source-layer": "roads",
        filter: ROADS,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": road, "line-width": roadWidth(0) },
      },
      {
        id: "road-names",
        type: "symbol",
        source,
        "source-layer": "roads",
        filter: ROADS,
        minzoom: 13,
        layout: {
          "symbol-placement": "line",
          "text-field": nameExpression(locale),
          "text-font": ["sans-serif"],
          "text-size": 12,
        },
        paint: { ...label, "text-halo-width": 1.5 },
      },
      {
        id: "place-names",
        type: "symbol",
        source,
        "source-layer": "places",
        filter: kinds("locality", "neighbourhood", "macrohood"),
        layout: {
          "text-field": nameExpression(locale),
          "text-font": ["sans-serif"],
          "text-size": 13,
        },
        paint: { ...label, "text-color": color("--fg-ink"), "text-halo-width": 1.5 },
      },
    ],
  };
}
