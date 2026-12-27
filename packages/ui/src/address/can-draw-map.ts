import { hasTiles } from "./tiles";

const hasWebGl = () => Boolean(document.createElement("canvas").getContext("webgl2"));

/** Whether a street map can be drawn here: WebGL and the tile file. MapLibre is not loaded. */
export const canDrawMap = async (): Promise<boolean> => hasWebGl() && (await hasTiles());
