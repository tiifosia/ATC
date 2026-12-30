import type { CameraState, Point2D, WorldBounds } from '../types/airport';

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;
export const EARTH_RADIUS_M = 6378137;

export const RKSI_REF_LAT = 37.4602;
export const RKSI_REF_LON = 126.4407;

/**
 * Convert geographic coordinates (WGS84 lat/lon in degrees) to local tangent plane
 * meters (x: East+, y: North+) centered at (refLat, refLon), applying Math.cos(refLat)
 * longitude correction to prevent horizontal distortion.
 */
export function latLonToMeters(
  lat: number,
  lon: number,
  refLat: number = RKSI_REF_LAT,
  refLon: number = RKSI_REF_LON
): Point2D {
  const cosRefLat = Math.cos(refLat * DEG_TO_RAD);
  const x = (lon - refLon) * DEG_TO_RAD * EARTH_RADIUS_M * cosRefLat;
  const y = (lat - refLat) * DEG_TO_RAD * EARTH_RADIUS_M;
  return [x, y];
}

/**
 * Inverse conversion from local plane meters (x: East+, y: North+) back to (lat, lon).
 */
export function metersToLatLon(
  x: number,
  y: number,
  refLat: number = RKSI_REF_LAT,
  refLon: number = RKSI_REF_LON
): { lat: number; lon: number } {
  const cosRefLat = Math.cos(refLat * DEG_TO_RAD);
  const lat = refLat + (y / EARTH_RADIUS_M) * RAD_TO_DEG;
  const lon = refLon + (x / (EARTH_RADIUS_M * cosRefLat)) * RAD_TO_DEG;
  return { lat, lon };
}

/**
 * Convert world meter coordinates (East+, North+) to Canvas CSS pixel coordinates (Right+, Down+).
 */
export function worldToScreen(
  wx: number,
  wy: number,
  camera: CameraState,
  viewportWidth: number,
  viewportHeight: number
): Point2D {
  const sx = viewportWidth * 0.5 + (wx - camera.centerX) * camera.pixelsPerMeter;
  const sy = viewportHeight * 0.5 - (wy - camera.centerY) * camera.pixelsPerMeter;
  return [sx, sy];
}

/**
 * Convert Canvas CSS pixel coordinates to world meter coordinates (East+, North+).
 */
export function screenToWorld(
  sx: number,
  sy: number,
  camera: CameraState,
  viewportWidth: number,
  viewportHeight: number
): Point2D {
  const wx = camera.centerX + (sx - viewportWidth * 0.5) / camera.pixelsPerMeter;
  const wy = camera.centerY - (sy - viewportHeight * 0.5) / camera.pixelsPerMeter;
  return [wx, wy];
}

/**
 * Compute an initial camera state that fits the given world bounds comfortably inside the viewport.
 */
export function computeFitCamera(
  bounds: WorldBounds,
  viewportWidth: number,
  viewportHeight: number,
  paddingRatio: number = 0.86
): CameraState {
  const spanX = Math.max(100, bounds.maxX - bounds.minX);
  const spanY = Math.max(100, bounds.maxY - bounds.minY);
  const centerX = (bounds.minX + bounds.maxX) * 0.5;
  const centerY = (bounds.minY + bounds.maxY) * 0.5;

  const usableW = Math.max(100, viewportWidth * paddingRatio);
  const usableH = Math.max(100, viewportHeight * paddingRatio);
  const pixelsPerMeter = Math.min(usableW / spanX, usableH / spanY);

  return { centerX, centerY, pixelsPerMeter };
}

export function formatLatLon(lat: number, lon: number): string {
  const latHem = lat >= 0 ? 'N' : 'S';
  const lonHem = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(4)}°${latHem} ${Math.abs(lon).toFixed(4)}°${lonHem}`;
}
