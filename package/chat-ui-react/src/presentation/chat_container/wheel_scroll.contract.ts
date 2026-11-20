/** Declaration-only contract extracted from wheel_scroll.ts. Runtime APIs remain in their original owner. */

export type WheelViewport = Pick<HTMLElement, "scrollTop">;

export type WheelSize = {
  clientHeight: number;
  maximum: number;
};
