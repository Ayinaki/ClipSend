/**
 * Window fit math.
 *
 * ClipSend's workbench is drawn for a fixed 1500x800 CSS layout. On smaller
 * displays, or at Windows display scaling above 100%, a 1500x800 DIP window
 * can be larger than the usable work area. Rather than make the layout itself
 * responsive, scale the whole window down and apply the same factor as the
 * renderer zoom: the CSS viewport still sees the 1500x800 design.
 *
 * This module is pure so the sizing math can be tested without Electron.
 */

const DESIGN_SIZE = Object.freeze({ width: 1500, height: 800 });
const WINDOW_MARGIN = 16;

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Compute a window size that fits a display work area.
 *
 * @param {{width:number,height:number}} workArea usable screen area in DIP
 * @param {{width:number,height:number}} [designSize] CSS design size
 * @param {number} [margin] gap to leave on every side of the work area
 * @returns {{scale:number,width:number,height:number}}
 */
function computeWindowFit(workArea, designSize = DESIGN_SIZE, margin = WINDOW_MARGIN) {
  const designWidth = positiveNumber(designSize && designSize.width, DESIGN_SIZE.width);
  const designHeight = positiveNumber(designSize && designSize.height, DESIGN_SIZE.height);
  const areaWidth = positiveNumber(workArea && workArea.width, 0);
  const areaHeight = positiveNumber(workArea && workArea.height, 0);
  const gap = Math.max(0, positiveNumber(margin, 0));

  // No usable screen data means there is nothing to fit against. Keep the
  // design at 100% rather than subtracting a margin from an invented area.
  if (!areaWidth || !areaHeight) {
    return { scale: 1, width: designWidth, height: designHeight };
  }

  const availableWidth = Math.max(1, areaWidth - gap * 2);
  const availableHeight = Math.max(1, areaHeight - gap * 2);

  // Never enlarge the design when there is more room than it needs, and round
  // the factor down so the scaled window cannot exceed the available area.
  const rawScale = Math.min(1, availableWidth / designWidth, availableHeight / designHeight);
  const scale = Math.max(0.01, Math.floor(rawScale * 1000) / 1000);

  // Ceil the window size: with a fractional zoom factor, a floor would leave
  // the CSS viewport a fraction below 1500x800 and clip the last pixel.
  return {
    scale,
    width: Math.max(1, Math.ceil(designWidth * scale)),
    height: Math.max(1, Math.ceil(designHeight * scale))
  };
}

/**
 * Keep a restored or fitted window inside one display's usable area.
 *
 * Positions can be negative on a monitor left of the primary one, so the
 * clamp uses the work area's own origin rather than assuming 0,0. When the
 * window is wider than the work area (a tiny display), pin it to the top-left
 * and let the right/bottom edge overhang rather than pushing the titlebar off.
 *
 * @param {{x:number,y:number}|null} position desired top-left in screen DIP
 * @param {{width:number,height:number}} size window size in DIP
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @returns {{x?:number,y?:number}} clamped position, or {} when unusable
 */
function clampWindowPosition(position, size, workArea) {
  if (!position || !size || !workArea) return {};
  if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return {};
  if (!Number.isFinite(workArea.x) || !Number.isFinite(workArea.y) ||
      !Number.isFinite(workArea.width) || !Number.isFinite(workArea.height)) {
    return {};
  }
  const width = Number.isFinite(size.width) ? size.width : 0;
  const height = Number.isFinite(size.height) ? size.height : 0;
  const maxX = workArea.x + workArea.width - width;
  const maxY = workArea.y + workArea.height - height;
  return {
    x: Math.min(Math.max(position.x, workArea.x), Math.max(workArea.x, maxX)),
    y: Math.min(Math.max(position.y, workArea.y), Math.max(workArea.y, maxY))
  };
}

module.exports = { DESIGN_SIZE, WINDOW_MARGIN, computeWindowFit, clampWindowPosition };
