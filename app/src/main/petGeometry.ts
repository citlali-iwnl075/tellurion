/** The capsule stays under the pointer when its panel opens, including next to the top edge. */
export function dockInArea(anchor: { right: number; bottom: number }, width: number, height: number, capsule: number, area: Rect) {
  const left = anchor.right <= area.x + area.width / 2;
  width = Math.min(area.width, width);
  height = Math.min(area.height, height);
  const edge = left ? area.x + width : area.x + area.width;
  const bounds = fitInArea({ right: edge, bottom: anchor.bottom }, width, height, area);
  const top = Math.max(0, Math.min(height - capsule, anchor.bottom - bounds.y - capsule));
  return { bounds, dock: { left, top } };
}

// Pure geometry for the pet window, kept free of Electron so it can be unit-tested.

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Rectangle of the given size hanging from the bottom-right anchor, shifted as a whole into `area`. */
export function fitInArea(anchor: { right: number; bottom: number }, width: number, height: number, area: Rect): Rect {
  const x = Math.min(Math.max(anchor.right - width, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(anchor.bottom - height, area.y), area.y + area.height - height);
  return { x, y, width, height };
}
