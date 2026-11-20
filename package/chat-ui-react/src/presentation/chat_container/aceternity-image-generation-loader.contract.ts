/** Declaration-only contract extracted from aceternity-image-generation-loader.tsx. Runtime APIs remain in their original owner. */

export type ImageGenerationLoaderEffect = "shimmer" | "wave" | "scale-wave" | "none";

export type ImageGenerationLoaderColors = readonly [from: string, to: string];

export type EasingPreset = "linear" | "ease-in" | "ease-out" | "ease-in-out";

export type ImageGenerationLoaderEasing = EasingPreset | (string & {}) | readonly [x1: number, y1: number, x2: number, y2: number] | ((progress: number) => number);

export type ImageGenerationLoaderProps = {
  className?: string;
  cellSize?: number;
  gap?: number;
  bandHeight?: number;
  duration?: number;
  effect?: ImageGenerationLoaderEffect;
  waveAmplitude?: number;
  scaleAmplitude?: number;
  colors?: ImageGenerationLoaderColors;
  text?: string;
  textLetterSpacing?: number;
  textWordSpacing?: number;
  overlayOpacity?: number;
  overlayExitDuration?: number;
  easing?: ImageGenerationLoaderEasing;
};
