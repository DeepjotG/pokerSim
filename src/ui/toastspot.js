// Where the toast stack goes on the table screen (pure: app.js measures, this decides). Toasts never cover the hero's
// cards or stack, the bet-sizing panel or the action buttons:
// - phone (viewport <= 640 px wide): under the top bar. The hero's pod sits on the bottom edge of the felt and the
//   sizing panel floats over the stage above the dock, so there is no room for them at the bottom;
// - desktop / tablet: just under the hero's pod when the whole stack fits above the floor (the dock, a floating sizing
//   panel or the Coach sheet, whichever is highest), else in the stage's bottom-left corner, unless the stage is so
//   low (a phone on its side) that the corner reaches the hero's pod: then under the top bar;
// - Coach sheet at Full (less than 120 px of stage above it): at the bottom of the sheet, above the dock or the sizing
//   panel, not over the top bar and the Coach button.
//
//   toastSpot({ stage: {top, bottom, left, width}, viewport: {width, height}, sizingTop?, sheetTop?,
//               hero?: {left, width, top, bottom}, stackHeight?, stackWidth? })
//     -> { anchor: 'top', top, left, side: false } | { anchor: 'bottom', bottom (px from the viewport bottom), left, side }

export function toastSpot({ stage, viewport, sizingTop = null, sheetTop = null, hero = null, stackHeight = 0, stackWidth = 0 }) {
  let floor = stage.bottom;
  if (Number.isFinite(sizingTop)) floor = Math.min(floor, sizingTop);
  let full = false;
  if (Number.isFinite(sheetTop)) {
    if (sheetTop - stage.top >= 120) floor = Math.min(floor, sheetTop);
    else full = true;
  }
  const centre = stage.left + stage.width / 2;
  const top = { anchor: 'top', top: Math.round(stage.top + 6), left: Math.round(centre), side: false };
  if (viewport.width <= 640 && !full) return top;
  const h = full ? null : hero;
  const side = !!h && floor - h.bottom < Math.max(50, (stackHeight || 0) + 16);
  // the corner stack would reach the hero's pod or its cards (about one pod height above it)
  const podH = h ? Math.max(0, h.bottom - (Number.isFinite(h.top) ? h.top : h.bottom)) : 0;
  if (side && stage.left + 14 + (stackWidth || 0) > h.left && floor - 10 - (stackHeight || 0) < h.bottom && floor - 10 > h.bottom - 2 * podH) return top;
  const left = side ? stage.left + 14 : h ? h.left + h.width / 2 : centre;
  return { anchor: 'bottom', bottom: Math.round(Math.max(8, viewport.height - floor + 10)), left: Math.round(left), side };
}
