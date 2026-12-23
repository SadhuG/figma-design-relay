// What Vite substitutes at build time; anything absent is undefined. Not `vite/client`, whose web-app
// types would leak into src/main, which runs in Figma's plugin sandbox.
interface ImportMetaEnv {
  /** The relay's WebSocket address, when not the default. */
  readonly VITE_FIGMA_DESIGN_RELAY_WS?: string;
  /** From package.json. */
  readonly VITE_FIGMA_DESIGN_RELAY_VERSION?: string;
  /** The dev slot's name; absent in a stable build, which shows no Dev pill. */
  readonly VITE_FIGMA_DESIGN_RELAY_SLOT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
