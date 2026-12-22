export const isFigJam = (): boolean => figma.editorType === "figjam";

export const requireWritableEditor = (toolName: string): void => {
  // Dev Mode is read-only — every figma.create*/setter throws at runtime there,
  // and the resulting errors are confusing. Reject up front with a clear hint.
  if (figma.editorType === "dev") {
    throw new Error(
      `${toolName} requires the plugin to be opened in Figma's design editor (Dev Mode is read-only). Switch to the design editor and re-run.`
    );
  }
};

export const requireFigmaDesign = (toolName: string): void => {
  if (figma.editorType !== "figma") {
    throw new Error(`${toolName} is only available in Figma Design`);
  }
};

export const requirePrototypes = (toolName: string): void => {
  if (isFigJam()) {
    throw new Error(`${toolName} is not available in FigJam (FigJam files have no prototypes)`);
  }
};
