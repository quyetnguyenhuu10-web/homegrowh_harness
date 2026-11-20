// @shared-leaf-reason: The image decoder and image-fetch guard must apply one immutable, shared set of image resource bounds before decoding.
// @shared-leaf-alternatives: Passing redundant bounds through every image call adds policy plumbing; copying security limits into independent leaves risks inconsistent acceptance.
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8192;
export const MAX_IMAGE_PIXELS = 40_000_000;
